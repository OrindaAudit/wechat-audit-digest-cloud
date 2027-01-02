#!/usr/bin/env node
/**
 * 数智审计资讯 · 云端前半段（GitHub Actions + Gemini API 免费层 + 126 SMTPS 极简纯文本邮件）
 * 零外部依赖（Node.js 20+ 原生 fetch / tls），无独立云端历史数据库。
 *
 * 职责边界：
 *   只负责「多路搜集 → 当期窗口过滤与本期去重 → Gemini 免费层 14 栏目初筛/翻译/摘要 → 发送 6 字段极简邮件」。
 *   后续「贴入 Obsidian 每日记录 → 原地补全勾选 → 近 7 天查重 → 公众号排版」交由本地 /wechat-audit-digest 完成。
 */

import fs from 'node:fs';
import tls from 'node:tls';
import dns from 'node:dns/promises';
import crypto from 'node:crypto';

const CATEGORIES = ['技术', '模型', '工具', '风险', '观点', '理论', '研究', '法规', '准则', '监管', '政策', '财会', '职场', '活动'];
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36';

// ==================== 1. 北京时间窗口（前一日 08:30 ～ 执行时间） ====================

function getBeijingNow() {
  return new Date(Date.now() + 8 * 3600 * 1000);
}

function formatBJ(dateObj) {
  const d = new Date(dateObj.getTime() + 8 * 3600 * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

function getWindowRange() {
  const nowMs = Date.now();
  const bjNow = getBeijingNow();
  const y = bjNow.getUTCFullYear();
  const m = bjNow.getUTCMonth();
  const day = bjNow.getUTCDate();
  // 前一日北京时间 08:30 = 前一日 UTC 00:30（Date.UTC 自动处理月初跨月/跨年）
  const startMs = Date.UTC(y, m, day - 1, 0, 30, 0);
  const endMs = nowMs;
  const dateStr = `${y}-${String(m + 1).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return {
    dateStr,
    startMs,
    endMs,
    label: `${formatBJ(new Date(startMs))} ～ ${formatBJ(new Date(endMs))}（北京时间）`
  };
}

// ==================== 2. 轻量 XML / RSS / HTML 解析工具 ====================

function decodeEntities(s) {
  return String(s || '')
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function parseRssItems(xml, defaultSource) {
  const out = [];
  const itemRegex = /<(item|entry)\b[^>]*>([\s\S]*?)<\/\1>/gi;
  let m;
  while ((m = itemRegex.exec(xml)) !== null) {
    const block = m[2];
    const title = decodeEntities((block.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    let link = (block.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i) || [])[1]
      || decodeEntities((block.match(/<link\b[^>]*>([\s\S]*?)<\/link>/i) || [])[1] || '');
    link = link.trim();
    const pubRaw = decodeEntities(
      (block.match(/<(?:pubDate|published|updated|dc:date)\b[^>]*>([\s\S]*?)<\/(?:pubDate|published|updated|dc:date)>/i) || [])[1] || ''
    );
    const desc = decodeEntities(
      (block.match(/<(?:description|summary|content:encoded)\b[^>]*>([\s\S]*?)<\/(?:description|summary|content:encoded)>/i) || [])[1] || ''
    ).slice(0, 320);
    const srcTag = decodeEntities((block.match(/<source\b[^>]*>([\s\S]*?)<\/source>/i) || [])[1] || '');
    const pubMs = pubRaw ? Date.parse(pubRaw) : NaN;
    if (title && link) {
      out.push({
        title,
        link,
        source: srcTag || defaultSource,
        pubMs: Number.isFinite(pubMs) ? pubMs : null,
        pubTime: Number.isFinite(pubMs) ? formatBJ(new Date(pubMs)) : '',
        snippet: desc
      });
    }
  }
  return out;
}

async function fetchText(url, timeoutMs = 10000) {
  const ua = url.includes('sec.gov') ? 'DigitalAuditInit/1.0 (tianpei.han@outlook.com)' : UA;
  const r = await fetch(url, {
    headers: { 'User-Agent': ua, 'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8' },
    signal: AbortSignal.timeout(timeoutMs)
  });
  if (!r.ok) throw new Error(`HTTP ${r.status}`);
  return await r.text();
}

function sleep(ms) {
  return new Promise(r => setTimeout(r, ms));
}

// ==================== 3. 多路公开免费信源采集 ====================

function buildSources() {
  const gn = (q, hl = 'zh-CN', gl = 'CN', ceid = 'CN:zh-Hans') =>
    `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=${hl}&gl=${gl}&ceid=${ceid}`;
  const bd = q => `https://www.baidu.com/s?rtt=4&bsst=1&cl=2&tn=news&word=${encodeURIComponent(q)}`;

  return [
    // 一、国内综合财经、科技与网络安全直连源（9 路）
    { type: 'cls', name: '财联社', url: 'https://www.cls.cn/subject/1321' },
    { type: '163', name: '网易科技', url: 'https://tech.163.com/special/00097UHL/tech_datalist.js' },
    { type: 'yicai', name: '第一财经快讯', url: 'https://www.yicai.com/api/ajax/getbrieflist?type=0&page=1&pagesize=25' },
    { type: 'rss', name: '36氪', url: 'https://36kr.com/feed' },
    { type: 'rss', name: '机器之心', url: 'https://www.jiqizhixin.com/rss' },
    { type: 'rss', name: '虎嗅', url: 'https://www.huxiu.com/rss/0.xml' },
    { type: 'rss', name: '钛媒体', url: 'https://www.tmtpost.com/rss.xml' },
    { type: 'rss', name: '雷峰网', url: 'https://www.leiphone.com/feed' },
    { type: 'rss', name: 'FreeBuf安全', url: 'https://www.freebuf.com/feed' },

    // 二、中文 AI 媒体、国产大厂技术团队与开发者/安全源（13 路）
    { type: 'rss', name: '量子位', url: 'https://www.qbitai.com/feed' },
    { type: 'rss', name: 'InfoQ中文', url: 'https://www.infoq.cn/feed' },
    { type: 'rss', name: 'IT之家', url: 'https://www.ithome.com/rss/' },
    { type: 'rss', name: '开源中国', url: 'https://www.oschina.net/news/rss' },
    { type: 'rss', name: 'HelloGitHub', url: 'https://hellogithub.com/rss' },
    { type: 'rss', name: '安全客', url: 'https://api.anquanke.com/data/v1/rss' },
    { type: 'rss', name: '少数派', url: 'https://sspai.com/feed' },
    { type: 'rss', name: '宝玉的博客', url: 'https://baoyu.io/feed.xml' },
    { type: 'rss', name: '美团技术团队', url: 'https://tech.meituan.com/feed/' },
    { type: 'rss', name: '字节跳动技术团队', url: 'https://wechat2rss.xlab.app/feed/4025ea55575daf8bfd8227e68b28d9638b073267.xml' },
    { type: 'rss', name: '阿里技术', url: 'https://wechat2rss.xlab.app/feed/6e1f9b775f7a5841ac1a94310f0478b45a02ec01.xml' },
    { type: 'rss', name: '腾讯技术工程', url: 'https://wechat2rss.xlab.app/feed/9685937b45fe9c7a526dbc32e4f24ba879a65b9a.xml' },
    { type: 'rss', name: '阮一峰的网络日志', url: 'https://www.ruanyifeng.com/blog/atom.xml' },

    // 三、10 路 Google News 中文专项定向检索（重点深挖中国审计科技、数智财会、国产 AI 与国内监管政策）
    { type: 'rss', name: 'GoogleNews-ZH-中国审计科技与数智审计', url: gn('(数智审计 OR 大数据审计 OR AI审计 OR 智能审计 OR 审计大模型 OR 审计智能体 OR 智慧审计) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-审计署与内审数字化', url: gn('(审计署 OR 政府审计 OR 内部审计 OR 央企审计 OR 国企审计) (数字化 OR 人工智能 OR 大数据 OR AI OR 智能体 OR 系统) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-注协与事务所AI转型', url: gn('(中注协 OR 会计师事务所 OR 注册会计师 OR 审计底稿 OR 电子函证) (AI OR 大模型 OR 智能体 OR 数字化 OR 科技 OR 系统) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-数智财会与财务科技', url: gn('(财务大模型 OR AI财务 OR 智能财税 OR 财务共享 OR 电子凭证 OR 数据资产入表 OR 财报大模型 OR 司库数字化) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-中国准则与财政监管', url: gn('(财政部 OR 中注协 OR 证监会 OR 交易所) (会计准则 OR 审计准则 OR 可持续披露 OR 内部控制 OR 信息技术 OR 监管通报) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-国产大模型与政企AI', url: gn('(DeepSeek OR 通义千问 OR 豆包 OR 混元 OR 文心 OR 智谱 OR Kimi OR MiniMax OR 华为昇腾 OR 蚂蚁数科) (发布 OR 开源 OR 模型 OR 智能体 OR OCR OR 算力) when:1d') },
    { type: 'rss', name: 'GoogleNews-ZH-中国AI政策与数据局', url: gn('(国家数据局 OR 工信部 OR 网信办 OR 人工智能法 OR 数据基础设施 OR 算力 OR 人工智能+) (政策 OR 印发 OR 征求意见 OR 规划 OR 试点) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-中国AI安全与金融风控', url: gn('(AI造假 OR 深度伪造 OR 数据泄露 OR 金融网络安全 OR 银行AI OR 银企直联 OR ERP安全 OR 反舞弊) (中国 OR 央行 OR 金融监管 OR 银行 OR 企业) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-国内审计财会研究与活动', url: gn('(数智审计 OR 财会数字化 OR 企业AI OR AI治理) (白皮书 OR 研究报告 OR 论坛 OR 峰会 OR 观点 OR 访谈) when:2d') },
    { type: 'rss', name: 'GoogleNews-ZH-国内财经科技快讯', url: gn('(大模型 OR 智能体 OR AI开源 OR OCR OR MCP OR 算力) (财联社 OR 第一财经 OR 36氪 OR 机器之心 OR 科创板日报 OR 界面新闻) when:1d') },

    // 四、4 路百度资讯错峰检索（专补国内部委、注协、数智审计与中文 AI 热点，间隔 1.5s）
    { type: 'baidu', name: 'BaiduNews-大数据与AI审计', url: bd('大数据审计 AI') },
    { type: 'baidu', name: 'BaiduNews-事务所与数智审计', url: bd('会计师事务所 人工智能 审计') },
    { type: 'baidu', name: 'BaiduNews-财政准则与数据政策', url: bd('财政部 国家数据局 人工智能') },
    { type: 'baidu', name: 'BaiduNews-国产大模型与安全风控', url: bd('国产大模型 数据安全 金融风控') },

    // 五、精选国际核心审计/会计/监管机构 RSS（7 路）
    { type: 'rss', name: 'SEC Press Releases', url: 'https://www.sec.gov/news/pressreleases.rss' },
    { type: 'rss', name: 'Accounting Today', url: 'https://www.accountingtoday.com/feed?rss=true' },
    { type: 'rss', name: 'The CPA Journal', url: 'https://www.cpajournal.com/feed/' },
    { type: 'rss', name: 'CFO Dive', url: 'https://www.cfodive.com/feeds/news/' },
    { type: 'rss', name: 'UK FCA News', url: 'https://www.fca.org.uk/news/rss.xml' },
    { type: 'rss', name: 'NIST News', url: 'https://www.nist.gov/news-events/news/rss.xml' },
    { type: 'rss', name: 'BIS Research & Papers', url: 'https://www.bis.org/doclist/bis_fsi_publs.rss' },

    // 六、精选全球头部 AI 实验室官方博客（6 路）
    { type: 'rss', name: 'OpenAI News', url: 'https://openai.com/news/rss.xml' },
    { type: 'rss', name: 'Anthropic News', url: 'https://raw.githubusercontent.com/Olshansk/rss-feeds/main/feeds/feed_anthropic_news.xml' },
    { type: 'rss', name: 'Google DeepMind Blog', url: 'https://deepmind.google/blog/rss.xml' },
    { type: 'rss', name: 'Google AI Blog', url: 'https://blog.google/technology/ai/rss/' },
    { type: 'rss', name: 'Hugging Face Blog', url: 'https://huggingface.co/blog/feed.xml' },
    { type: 'rss', name: 'NVIDIA Blog', url: 'https://blogs.nvidia.com/feed/' },

    // 七、精选国际科技与安全核心源（5 路）
    { type: 'rss', name: 'TechCrunch AI', url: 'https://techcrunch.com/category/artificial-intelligence/feed/' },
    { type: 'rss', name: 'MIT Technology Review', url: 'https://www.technologyreview.com/feed/' },
    { type: 'rss', name: 'BleepingComputer', url: 'https://www.bleepingcomputer.com/feed/' },
    { type: 'rss', name: 'The Hacker News', url: 'https://feeds.feedburner.com/TheHackersNews' },
    { type: 'rss', name: 'CISA Advisories', url: 'https://www.cisa.gov/cybersecurity-advisories/all.xml' },

    // 八、3 路英文 Google News 精选（仅保留国际准则/四大、重磅模型与重大安全监管）
    { type: 'rss', name: 'GoogleNews-EN-AuditBig4', url: gn('(IAASB OR PCAOB OR AICPA OR IFRS OR ISSB OR ISACA OR IIA OR PwC OR Deloitte OR EY OR KPMG) (AI OR audit OR digital OR automation OR accounting) when:1d', 'en-US', 'US', 'US:en') },
    { type: 'rss', name: 'GoogleNews-EN-AIModelsAgents', url: gn('(LLM OR "AI model" OR "AI agent" OR "open-weight" OR MCP OR OCR) (OpenAI OR Anthropic OR Google OR Meta OR NVIDIA OR DeepSeek OR Microsoft) when:1d', 'en-US', 'US', 'US:en') },
    { type: 'rss', name: 'GoogleNews-EN-CyberAIRegulation', url: gn('("AI Act" OR "AI regulation" OR "AI cyberattack" OR "AI fraud" OR "data breach" OR NIST OR SEC) (AI OR financial OR audit OR enterprise) when:1d', 'en-US', 'US', 'US:en') }
  ];
}

function parseBaiduTime(s) {
  const now = Date.now();
  const str = String(s || '').trim();
  let m;
  if ((m = str.match(/^(\d+)\s*分钟前$/))) return now - Number(m[1]) * 60 * 1000;
  if ((m = str.match(/^(\d+)\s*小时前$/))) return now - Number(m[1]) * 3600 * 1000;
  if ((m = str.match(/^(\d+)\s*天前$/))) return now - Number(m[1]) * 86400 * 1000;
  const bjNow = new Date(now + 8 * 3600 * 1000);
  const y = bjNow.getUTCFullYear();
  const baseUtc = Date.UTC(y, bjNow.getUTCMonth(), bjNow.getUTCDate()) - 8 * 3600 * 1000;
  if (str === '今天') return baseUtc + 9 * 3600 * 1000;
  if (str === '昨天') return baseUtc - 86400 * 1000 + 18 * 3600 * 1000;
  if ((m = str.match(/^今天\s*(\d{1,2}):(\d{2})$/))) return baseUtc + Number(m[1]) * 3600 * 1000 + Number(m[2]) * 60 * 1000;
  if ((m = str.match(/^昨天\s*(\d{1,2}):(\d{2})$/))) return baseUtc - 86400 * 1000 + Number(m[1]) * 3600 * 1000 + Number(m[2]) * 60 * 1000;
  if ((m = str.match(/^前天\s*(\d{1,2}):(\d{2})$/))) return baseUtc - 2 * 86400 * 1000 + Number(m[1]) * 3600 * 1000 + Number(m[2]) * 60 * 1000;
  if ((m = str.match(/^(\d{4})年(\d{1,2})月(\d{1,2})日(?:\s*(\d{1,2}):(\d{2}))?$/))) {
    return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 12), Number(m[5] || 0)) - 8 * 3600 * 1000;
  }
  if ((m = str.match(/^(\d{1,2})月(\d{1,2})日$/))) {
    return Date.UTC(y, Number(m[1]) - 1, Number(m[2]), 12, 0) - 8 * 3600 * 1000;
  }
  return null;
}

async function fetchOneSource(src) {
  try {
    const raw = await fetchText(src.url, 12000);
    if (src.type === 'rss') return parseRssItems(raw, src.name).slice(0, 25);
    if (src.type === 'baidu') {
      if (/wappass\.baidu\.com|百度安全验证/i.test(raw)) {
        console.warn(`[WARN] Baidu News returned verification gate (${src.name}), skipped.`);
        return [];
      }
      const blocks = raw.split(/<div class="result-op c-container/i).slice(1);
      return blocks.slice(0, 12).map(b => {
        const tm = b.match(/<h3[^>]*class="news-title[^"]*"[^>]*>[\s\S]*?<a[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i);
        const srcM = b.match(/aria-label="新闻来源：([^"]+)"/i);
        const timeM = b.match(/aria-label="发布于：([^"]+)"/i);
        const descM = b.match(/class="c-font-normal c-color-text"[^>]*aria-label="([^"]+)"/i);
        const pubMs = timeM ? parseBaiduTime(timeM[1]) : null;
        return {
          title: tm ? decodeEntities(tm[2]) : '',
          link: tm ? tm[1].replace(/&amp;/g, '&').trim() : '',
          source: srcM ? decodeEntities(srcM[1]) : src.name,
          pubMs,
          pubTime: pubMs ? formatBJ(new Date(pubMs)) : (timeM ? timeM[1] : ''),
          snippet: descM ? decodeEntities(descM[1]).slice(0, 260) : ''
        };
      }).filter(x => x.title && x.link);
    }
    if (src.type === 'cls') {
      const m = raw.match(/<script id="__NEXT_DATA__"[^>]*>([\s\S]*?)<\/script>/);
      if (!m) return [];
      const items = [];
      const re = /"article_id":(\d+),"article_type":-?\d+,"article_title":"([^"]{6,400})","article_brief":"([^"]*)"[\s\S]{0,220}?"article_time":(\d+)/g;
      let hit;
      while ((hit = re.exec(m[1])) !== null && items.length < 30) {
        const id = hit[1];
        const rawTitle = hit[2].replace(/\\"/g, '"').replace(/\\n/g, ' ');
        const brief = hit[3].replace(/\\"/g, '"').replace(/\\n/g, ' ');
        const tsMs = Number(hit[4]) * 1000;
        const bracketM = rawTitle.match(/^【([^】]+)】([\s\S]*)$/);
        const title = bracketM ? bracketM[1] : rawTitle.slice(0, 90);
        const snippet = (bracketM ? bracketM[2] : brief || rawTitle).slice(0, 320);
        items.push({
          title,
          link: `https://www.cls.cn/detail/${id}`,
          source: '财联社',
          pubMs: tsMs,
          pubTime: formatBJ(new Date(tsMs)),
          snippet
        });
      }
      return items;
    }
    if (src.type === '163') {
      const jsonStr = raw.replace(/^\s*data_callback\(/, '').replace(/\)\s*;?\s*$/, '');
      const arr = JSON.parse(jsonStr);
      return (Array.isArray(arr) ? arr : []).slice(0, 25).map(it => {
        const pubMs = it.time ? Date.parse(it.time.replace(/\//g, '-') + '+08:00') : NaN;
        return {
          title: it.title || '',
          link: it.docurl || '',
          source: '网易科技',
          pubMs: Number.isFinite(pubMs) ? pubMs : null,
          pubTime: Number.isFinite(pubMs) ? formatBJ(new Date(pubMs)) : (it.time || ''),
          snippet: (it.digest || '').slice(0, 260)
        };
      }).filter(x => x.title && x.link);
    }
    if (src.type === 'yicai') {
      const arr = JSON.parse(raw);
      return (Array.isArray(arr) ? arr : []).slice(0, 25).map(it => {
        const pubMs = it.CreateDate ? Date.parse(it.CreateDate + '+08:00') : NaN;
        const link = it.url ? (it.url.startsWith('http') ? it.url : 'https://www.yicai.com' + it.url) : (it.ShareUrl || '');
        const body = decodeEntities(it.newcontent || it.LiveContent || '').slice(0, 280);
        return {
          title: decodeEntities(it.LiveTitle || body.slice(0, 60)),
          link,
          source: '第一财经快讯',
          pubMs: Number.isFinite(pubMs) ? pubMs : null,
          pubTime: Number.isFinite(pubMs) ? formatBJ(new Date(pubMs)) : '',
          snippet: body
        };
      }).filter(x => x.title && x.link);
    }
    if (src.type === 'hf') {
      const arr = JSON.parse(raw);
      return (Array.isArray(arr) ? arr : []).slice(0, 12).map(it => {
        const p = it.paper || {};
        const pubMs = it.publishedAt ? Date.parse(it.publishedAt) : NaN;
        return {
          title: p.title || it.title || '',
          link: p.id ? `https://huggingface.co/papers/${p.id}` : '',
          source: 'Hugging Face Papers',
          pubMs: Number.isFinite(pubMs) ? pubMs : null,
          pubTime: Number.isFinite(pubMs) ? formatBJ(new Date(pubMs)) : '',
          snippet: (p.summary || '').replace(/\s+/g, ' ').slice(0, 280)
        };
      }).filter(x => x.title && x.link);
    }
    return [];
  } catch (e) {
    console.warn(`[WARN] Source failed (${src.name}): ${e.message}`);
    return [];
  }
}

async function fetchAllSources(sources) {
  const direct = sources.filter(s => !s.url.includes('news.google.com') && s.type !== 'baidu');
  const gnews = sources.filter(s => s.url.includes('news.google.com'));
  const baidu = sources.filter(s => s.type === 'baidu');

  const directPromise = Promise.all(direct.map(fetchOneSource));
  const gnewsPromise = (async () => {
    const out = [];
    for (let i = 0; i < gnews.length; i++) {
      if (i > 0) await sleep(1500);
      out.push(await fetchOneSource(gnews[i]));
    }
    return out;
  })();
  const baiduPromise = (async () => {
    const out = [];
    for (let i = 0; i < baidu.length; i++) {
      if (i > 0) await sleep(1500);
      out.push(await fetchOneSource(baidu[i]));
    }
    return out;
  })();

  const [directResults, gnewsResults, baiduResults] = await Promise.all([directPromise, gnewsPromise, baiduPromise]);
  return [...directResults, ...gnewsResults, ...baiduResults].flat();
}

// ==================== 4. 当期窗口与本期内部去重 ====================

function normalizeText(t) {
  return String(t || '').toLowerCase().replace(/[\s\p{P}\p{S}_]+/gu, '');
}

function bigramDice(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length < 2 || b.length < 2) return 0;
  const map = new Map();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    map.set(bg, (map.get(bg) || 0) + 1);
  }
  let inter = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const c = map.get(bg) || 0;
    if (c > 0) { inter++; map.set(bg, c - 1); }
  }
  return (2 * inter) / (a.length - 1 + b.length - 1);
}

function isDuplicateTitle(title, existingTitles) {
  const n = normalizeText(title);
  if (!n) return true;
  for (const old of existingTitles) {
    if (n === old || bigramDice(n, old) >= 0.62) return true;
    if (n.length >= 10 && old.length >= 10 && (n.includes(old) || old.includes(n))) return true;
  }
  return false;
}

const SIGNAL_RE = /AI|大模型|模型|智能体|Agent|算力|芯片|GPU|开源|OCR|MCP|LLM|DeepSeek|Claude|Gemini|OpenAI|Anthropic|DeepMind|GPT|混元|通义|豆包|百灵|文心|智谱|Kimi|MiniMax|昇腾|蚂蚁数科|审计|会计|财会|财报|财务|财税|司库|函证|底稿|内审|事务所|数据|隐私|安全|漏洞|木马|黑客|网攻|泄露|密码|反舞弊|监管|通报|处罚|工信部|网信办|数据局|财政部|审计署|证监会|注协|Token|词元|电子凭证|合规|算法|人工智能|artificial intelligence|cyber|ransomware|breach|vulnerability|zero-day|CVE|privacy|GDPR|AI Act|NIST|CISA|audit|accounting|CPA|CFO|SEC|IAASB|PCAOB|IFRS|ISSB|ISACA|IIA|FCA|BIS|fintech|compliance|governance|encryption|cryptography|ERP|银行|金融|职场|办公/i;

const AUDIT_TECH_PRIORITY_RE = /审计|注协|事务所|底稿|函证|会计准则|审计准则|审计署|内审|财政部|财会|财务共享|财务大模型|智能财税|电子凭证|数据资产|入表|反舞弊|内控|ITGC|合规科技|RegTech|可持续披露|IAASB|PCAOB|IFRS|ISSB/i;

function isChineseText(s) {
  return /[\u4e00-\u9fff]/.test(String(s || ''));
}

function prefilterRawItems(rawItems, windowRange) {
  const seen = [];
  const perSourceCount = new Map();
  const zhKept = [];
  const enKept = [];
  // 优先保留命中审计/财会科技核心词的条目，再按时间倒序；中文配额 90 条、英文配额 30 条（3:1 突出国内与审计科技）
  const ordered = [...rawItems].sort((a, b) => {
    const pa = AUDIT_TECH_PRIORITY_RE.test(a.title + ' ' + a.snippet) ? 1 : 0;
    const pb = AUDIT_TECH_PRIORITY_RE.test(b.title + ' ' + b.snippet) ? 1 : 0;
    if (pb !== pa) return pb - pa;
    return (b.pubMs || 0) - (a.pubMs || 0);
  });
  for (const it of ordered) {
    if (it.pubMs !== null && (it.pubMs < windowRange.startMs - 15 * 60 * 1000 || it.pubMs > windowRange.endMs + 3600 * 1000)) {
      continue;
    }
    const text = it.title + ' ' + it.snippet;
    if (!SIGNAL_RE.test(text)) continue;
    if (isDuplicateTitle(it.title, seen)) continue;
    const isZh = isChineseText(it.title);
    const isAuditCore = AUDIT_TECH_PRIORITY_RE.test(text);
    const srcKey = it.source || 'unknown';
    const curCnt = perSourceCount.get(srcKey) || 0;
    const srcLimit = isZh && isAuditCore ? 8 : 5;
    if (curCnt >= srcLimit) continue;
    if (isZh && zhKept.length >= 90) continue;
    if (!isZh && enKept.length >= 30) continue;
    perSourceCount.set(srcKey, curCnt + 1);
    seen.push(normalizeText(it.title));
    if (isZh) zhKept.push(it);
    else enKept.push(it);
  }
  const auditCoreCnt = zhKept.filter(x => AUDIT_TECH_PRIORITY_RE.test(x.title + ' ' + x.snippet)).length;
  console.log(`[INFO] Prefilter split: ZH=${zhKept.length} (audit/finance core=${auditCoreCnt}), EN=${enKept.length}`);
  return [...zhKept, ...enKept];
}

// ==================== 5. Gemini API 免费层筛选（优先最新 Flash 模型） ====================

function scoreGeminiModel(name) {
  const isLite = /lite/i.test(name);
  const isPreview = /preview/i.test(name);
  if (name === 'gemini-flash-latest') return 9500;
  if (name === 'gemini-flash-lite-latest') return 4500;
  const verM = name.match(/gemini-(\d+)(?:\.(\d+))?/i);
  const major = verM ? Number(verM[1]) : 0;
  const minor = verM && verM[2] ? Number(verM[2]) : 0;
  const verScore = major * 1000 + minor * 100;
  const tierBase = isLite ? 0 : 5000;
  const stabilityBonus = isPreview ? 0 : 20;
  return tierBase + verScore + stabilityBonus;
}

async function discoverGeminiModels(apiKey) {
  const preferred = [];
  if (process.env.GEMINI_MODEL && process.env.GEMINI_MODEL.trim()) {
    preferred.push(process.env.GEMINI_MODEL.trim());
  }
  try {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?key=${encodeURIComponent(apiKey)}`, {
      signal: AbortSignal.timeout(10000)
    });
    if (r.ok) {
      const data = await r.json();
      const flashModels = (data.models || [])
        .filter(m => (m.supportedGenerationMethods || []).includes('generateContent'))
        .map(m => m.name.replace(/^models\//, ''))
        .filter(name =>
          /gemini/i.test(name)
          && /flash/i.test(name)
          && !/omni|image|audio|tts|live|exp|thinking|robotics|computer-use|embedding|aqa|001$/i.test(name)
        );
      flashModels.sort((a, b) => scoreGeminiModel(b) - scoreGeminiModel(a) || b.localeCompare(a));
      for (const fm of flashModels) {
        if (!preferred.includes(fm)) preferred.push(fm);
      }
    }
  } catch (e) {
    console.warn('[WARN] Gemini ListModels failed, using defaults:', e.message);
  }
  for (const fallback of ['gemini-flash-latest', 'gemini-2.5-flash', 'gemini-flash-lite-latest', 'gemini-2.5-flash-lite']) {
    if (!preferred.includes(fallback)) preferred.push(fallback);
  }
  const picked = preferred.slice(0, 8);
  console.log('[INFO] Candidate Gemini models (newest first):', picked.join(', '));
  return picked;
}

async function curateWithGemini(candidates, windowRange) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) throw new Error('Missing GEMINI_API_KEY environment variable');

  const modelCandidates = await discoverGeminiModels(apiKey);
  const compactList = candidates.map((c, idx) => ({
    i: idx + 1,
    t: c.title,
    time: c.pubTime || '时间待核',
    src: c.source,
    url: c.link,
    desc: c.snippet.slice(0, 220)
  }));

  const prompt = `你是微信公众号「数智审计.init」的每日资讯初筛编辑。请从下方抓取到的原始新闻线索中，严格按以下规则筛选出 12～22 条高质量、属于「${windowRange.label}」窗口的资讯，输出纯 JSON 数组（不要输出任何解释文字）。

【地域与领域权重（必须优先遵守）】
- **以中国国内新闻为主（建议占总条数的 70%～80%）**，特别优先收录**与中国审计相关的科技新闻**：包括大数据审计、AI/智能体审计、审计署与政府审计数字化、央国企内审数智化、中注协与会计师事务所 AI 转型/底稿/电子函证科技应用、数智财会/智能财税/财务共享/电子凭证/数据资产入表、中国财政部/证监会/国家数据局/网信办/工信部相关政策法规与涉 IT 监管、国产大模型/开源工具在政企与财审领域的实质进展，以及国内 AI 安全与金融反舞弊风控。
- **国际新闻严控在 20%～30%（约 3～6 条）**：只精选真正具有全球重大影响力的前沿大模型/技术发布、国际审计与会计准则动态（IAASB / PCAOB / IFRS / ISSB 等）或重大安全/监管事件；不要堆砌一般性的海外科技或企业花边新闻。

【核心选题红线（必须严格执行）】
1. 重点收录与「中国数智审计 / 审计科技 / 数智财会 / AI 技术与模型 / 可用工具 / AI 与网络安全风控 / 数据与 AI 立法监管政策 / 权威行业观点 / 审计数字化与 AI 职场」强相关的新闻，**同时正常收录境内外审计准则、会计准则（CAS / IFRS / ISA / PCAOB / AICPA / ISSB 等）及其相关官方要求、修订、解释与应用指南**。
2. 严禁收录纯传统事务性审计/财会杂讯（如常规中标、日常人事、普通年报财报处罚）、娱乐八卦、手机/汽车/家电消费新闻。
3. 证监/财政/注协监管处罚仅收录明确涉及 IT 审计、信息系统控制、电子底稿/函证或 AI 造假的案件；切忌仅因公司名字含“智能/科技/数据”就误收。
4. 技术/模型类只收实质性技术进步、开源或商用新模型、实用框架与算力突破；剔除无技术进步意义的商业博弈翻车评测、噱头榜单和纯股价/ETF 涨跌快讯。
5. 同一事件只保留 1 条最权威/信息最全的来源。

【14 个固定栏目（category 必须严格从以下 14 个词中选 1 个）】
技术、模型、工具、风险、观点、理论、研究、法规、准则、监管、政策、财会、职场、活动
- 具体基础模型/多模态/OCR/代码模型发布或开源归「模型」；底层算力、智能体架构框架与协议归「技术」；开箱即用软件/插件/平台归「工具」。
- 人物访谈、大会演讲、行业评述与争议表态归「观点」；「理论」专指审计理论与方法论；「研究」侧重学术论文、实证报告、行业白皮书与专题调研数据。
- 行业峰会、论坛、沙龙、赛事、专题培训与征文通知归「活动」（若报道重点是某嘉宾观点则归「观点」）。
- 官方机构通报、警示、罚单归「监管」；攻击事件、数据泄露、隐私争议、司法侵权判例归「风险」；审计准则、会计准则及相关官方要求/修订/解释/指南归「准则」。

【撰写规范（5 条硬要求）】
1. 只写事实、具体功能、参数、条款或观点本身，严禁强行附会“可用于年报复核/审计底稿核对”等套话。
2. 尽量沿用原始线索中的客观描述，简介控制在 2～3 句（约 60～130 字），严格区分「事件发生日」与「文章发布日」：仅当原文明确写出事件实际发生或官方文件正式印发的具体日期时才写日期；若原文未明确给出事件发生日，则不写日期，严禁把 RSS/文章的发布时间（time 字段）当作事件发生日期，也不要写“X 月 X 日消息/报道”来凑日期。
3. 严禁病句（检查主谓宾，杜绝双谓语粘连或中英文硬拼）；禁用“赋能”“抓手”“闭环”“重塑行业格局”等 AI 套话。
4. 英文新闻必须将 title 和 summary 全部直译为规范书面中文，保留专业术语与缩写（如 IAASB、PCAOB、ITGC、MCP、Agent、OCR 等）。
5. url 必须原样使用原始线索中的真实 url，严禁编造或修改链接。

【输出 JSON 格式】
仅输出 JSON 数组，按 14 栏目顺序排列，每条对象字段如下：
[
  {
    "category": "模型",
    "pubTime": "2026-12-29 09:30",
    "source": "来源媒体名",
    "title": "规范中文标题",
    "summary": "60-130字客观中文简介（仅原文明确写出事件发生日时带日期，无则不写）",
    "url": "原始真实链接"
  }
]

【原始新闻线索（共 ${compactList.length} 条）】
${JSON.stringify(compactList)}`;

  let lastErr = null;
  for (const model of modelCandidates) {
    console.log(`[INFO] Calling Gemini Free Tier model: ${model}`);
    try {
      const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
      const r = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ role: 'user', parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.2,
            responseMimeType: 'application/json'
          }
        }),
        signal: AbortSignal.timeout(90000)
      });
      if (!r.ok) {
        const errText = await r.text();
        lastErr = new Error(`${model} HTTP ${r.status}: ${errText.slice(0, 260)}`);
        console.warn('[WARN]', lastErr.message);
        continue;
      }
      const data = await r.json();
      const rawText = (data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join('').trim();
      const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
      const parsed = JSON.parse(cleaned);
      if (!Array.isArray(parsed)) throw new Error('Gemini returned non-array JSON');
      console.log(`[INFO] Gemini (${model}) selected ${parsed.length} items.`);
      return { model, items: parsed };
    } catch (e) {
      lastErr = e;
      console.warn(`[WARN] Model ${model} failed:`, e.message);
    }
  }
  throw lastErr || new Error('All Gemini free-tier models failed');
}

// ==================== 6. 极简 6 字段纯文本邮件格式 ====================

function formatPlainMail(items, windowRange, modelUsed) {
  const orderMap = Object.fromEntries(CATEGORIES.map((c, i) => [c, i]));
  const sorted = [...items]
    .filter(it => it && it.title && it.url)
    .map(it => ({
      category: CATEGORIES.includes(it.category) ? it.category : '技术',
      pubTime: String(it.pubTime || '时间待核').trim(),
      source: String(it.source || '公开来源').trim(),
      title: String(it.title || '').trim(),
      summary: String(it.summary || '').trim(),
      url: String(it.url || '').trim()
    }))
    .sort((a, b) => (orderMap[a.category] ?? 99) - (orderMap[b.category] ?? 99));

  const lines = [
    `数智审计资讯采集（${windowRange.dateStr}）`,
    `时间窗口：${windowRange.label}`,
    `条目总数：${sorted.length} 条${modelUsed ? `（筛选模型：${modelUsed}）` : ''}`,
    '说明：可直接筛选、补充自找资讯贴进 Obsidian 当日记录后，发给本地 /wechat-audit-digest 原地补全勾选并生成公众号排版 HTML。',
    ''
  ];

  sorted.forEach((it, idx) => {
    lines.push(`【${idx + 1}】`);
    lines.push(`分类：${it.category}`);
    lines.push(`发布时间：${it.pubTime}`);
    lines.push(`来源：${it.source}`);
    lines.push(`题目：${it.title}`);
    lines.push(`简介：${it.summary}`);
    lines.push(`链接：${it.url}`);
    lines.push('');
  });

  return { sorted, text: lines.join('\n').trim() + '\n' };
}

// ==================== 7. 零依赖 126.com SMTPS 纯文本直发 ====================

function b64Lines(str) {
  return Buffer.from(String(str), 'utf8').toString('base64').replace(/.{1,76}/g, '$&\r\n').replace(/\r\n$/, '');
}

function encodeRfc2047(str) {
  return '=?UTF-8?B?' + Buffer.from(String(str), 'utf8').toString('base64') + '?=';
}

function sendPlainSmtpsSingle({ host, port, servername, user, pass, to, subject, textBody }) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: servername || host, timeout: 15000 });
    let buffer = '';
    let pending = null;

    function readResp() { return new Promise((res, rej) => { pending = { res, rej }; flush(); }); }
    function flush() {
      if (!pending) return;
      const lines = buffer.split('\r\n');
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i])) {
          const resp = lines.slice(0, i + 1).join('\r\n');
          buffer = lines.slice(i + 1).join('\r\n');
          const { res } = pending;
          pending = null;
          res(resp);
          return;
        }
      }
    }
    socket.on('data', c => { buffer += c.toString('utf8'); flush(); });
    socket.on('error', err => { if (pending) { pending.rej(err); pending = null; } else reject(err); });
    socket.on('timeout', () => socket.destroy(new Error('SMTP timeout')));

    async function cmd(line, expect) {
      if (line !== null) socket.write(line + '\r\n');
      const resp = await readResp();
      if (!resp.startsWith(expect)) throw new Error(`SMTP expected ${expect}, got: ${resp}`);
      return resp;
    }

    socket.once('secureConnect', async () => {
      try {
        await cmd(null, '220');
        await cmd('EHLO github-actions.local', '250');
        await cmd('AUTH LOGIN', '334');
        await cmd(Buffer.from(user, 'utf8').toString('base64'), '334');
        await cmd(Buffer.from(pass, 'utf8').toString('base64'), '235');
        await cmd(`MAIL FROM:<${user}>`, '250');
        await cmd(`RCPT TO:<${to}>`, '250');
        await cmd('DATA', '354');

        const msgId = `<${Date.now()}.${crypto.randomBytes(6).toString('hex')}@${user.split('@')[1] || '126.com'}>`;
        const mime = [
          `From: ${encodeRfc2047('数智审计资讯采集')} <${user}>`,
          `To: <${to}>`,
          `Subject: ${encodeRfc2047(subject)}`,
          `Date: ${new Date().toUTCString()}`,
          `Message-ID: ${msgId}`,
          'MIME-Version: 1.0',
          'Content-Type: text/plain; charset="UTF-8"',
          'Content-Transfer-Encoding: base64',
          '',
          b64Lines(textBody),
          ''
        ].join('\r\n');

        socket.write(mime + '\r\n.\r\n');
        const dataResp = await readResp();
        if (!dataResp.startsWith('250')) throw new Error('SMTP DATA rejected: ' + dataResp);
        await cmd('QUIT', '221').catch(() => {});
        socket.end();
        resolve({ response: dataResp.trim(), messageId: msgId });
      } catch (e) {
        socket.destroy();
        reject(e);
      }
    });
  });
}

async function resolveIpv4Candidates(host) {
  // 优先用阿里 DoH 拿国内 IPv4，避开海外故障节点与不可达的 IPv6
  try {
    const res = await fetch(`https://dns.alidns.com/resolve?name=${encodeURIComponent(host)}&type=A`, {
      headers: { accept: 'application/dns-json' },
      signal: AbortSignal.timeout(5000)
    });
    if (res.ok) {
      const data = await res.json();
      const ips = (data.Answer || []).filter(a => a.type === 1).map(a => a.data);
      if (ips.length) return ips;
    }
  } catch (e) {
    console.log('[WARN] DoH resolve failed, fallback to system DNS:', e.message);
  }
  try {
    const ips = await dns.resolve4(host);
    if (ips.length) return ips;
  } catch (e) {}
  return [host];
}

async function sendPlainSmtps({ host, port, user, pass, to, subject, textBody }) {
  const primary = host === 'smtp.126.com' ? await resolveIpv4Candidates(host) : [host];
  const fallbackIps = host === 'smtp.126.com' ? ['111.124.203.56', '111.124.203.46'] : [];
  const candidates = [...new Set([...primary, ...fallbackIps])];
  console.log(`[INFO] SMTP IPv4 candidates: ${candidates.join(', ')}`);
  let lastErr = null;
  for (const ip of candidates.slice(0, 4)) {
    try {
      const r = await sendPlainSmtpsSingle({ host: ip, port, servername: host, user, pass, to, subject, textBody });
      console.log(`[INFO] SMTP connected via ${ip}:${port}`);
      return r;
    } catch (e) {
      lastErr = e;
      console.log(`[WARN] SMTP via ${ip}:${port} failed: ${e.message}; trying next...`);
    }
  }
  throw lastErr;
}

// ==================== 8. 主流程 ====================

(async () => {
  const dryRun = process.env.DRY_RUN === 'true' || process.argv.includes('--dry-run');
  const windowRange = getWindowRange();
  console.log(`[INFO] Window: ${windowRange.label} | dryRun=${dryRun}`);

  const sources = buildSources();
  const rawItems = await fetchAllSources(sources);
  console.log(`[INFO] Raw fetched items: ${rawItems.length} across ${sources.length} sources`);

  const prefiltered = prefilterRawItems(rawItems, windowRange);
  console.log(`[INFO] After window + signal + dedupe prefilter: ${prefiltered.length} items`);

  let curatedItems = [];
  let modelUsed = '';
  if (process.env.GEMINI_API_KEY) {
    const res = await curateWithGemini(prefiltered, windowRange);
    curatedItems = res.items;
    modelUsed = res.model;
  } else if (dryRun) {
    curatedItems = prefiltered.slice(0, 8).map(c => ({
      category: '技术',
      pubTime: c.pubTime || '时间待核',
      source: c.source,
      title: c.title,
      summary: c.snippet || c.title,
      url: c.link
    }));
    modelUsed = 'dry-run-no-llm';
  } else {
    throw new Error('Missing GEMINI_API_KEY');
  }

  const { sorted, text } = formatPlainMail(curatedItems, windowRange, modelUsed);

  const outIdx = process.argv.indexOf('--out');
  const outPath = outIdx >= 0 ? process.argv[outIdx + 1] : (process.env.COLLECTED_OUT || '');
  if (outPath) {
    fs.writeFileSync(outPath, JSON.stringify({ date: windowRange.dateStr, window: windowRange.label, model: modelUsed, items: sorted }, null, 2), 'utf8');
    console.log(`[OK] Wrote ${sorted.length} collected items to ${outPath}`);
    return;
  }

  if (dryRun) {
    console.log('\n===== DRY RUN MAIL PREVIEW =====\n' + text.slice(0, 1500));
    console.log(`[OK] Dry run complete. Total formatted items: ${sorted.length}`);
    return;
  }

  if (sorted.length === 0) {
    console.log('[INFO] No qualifying items in this window; skipping email.');
    return;
  }

  const host = process.env.SMTP_HOST || 'smtp.126.com';
  const port = Number(process.env.SMTP_PORT || 465);
  const user = process.env.SMTP_USER;
  const pass = process.env.SMTP_PASS;
  const to = process.env.MAIL_TO;
  if (!user || !pass || !to) throw new Error('Missing SMTP_USER / SMTP_PASS / MAIL_TO');

  const subject = `数智审计资讯采集【${windowRange.dateStr}】（${sorted.length}条）`;
  const mailRes = await sendPlainSmtps({ host, port, user, pass, to, subject, textBody: text });
  console.log('[OK] Email delivered:', JSON.stringify({ to, subject, ...mailRes }));
})();
