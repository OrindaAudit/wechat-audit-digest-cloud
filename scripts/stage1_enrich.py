"""Stage 1: Read today's Obsidian note from OneDrive, fetch WeChat articles,
strip redirect wrappers, classify & enrich with LLM, and write back `- [ ]` checklist.
"""

import argparse
import datetime
import html
import os
import re
import urllib.parse
from typing import Dict, List, Tuple

import requests
from bs4 import BeautifulSoup
from openai import OpenAI

from onedrive_client import OneDriveClient

BJT = datetime.timezone(datetime.timedelta(hours=8))

SYSTEM_PROMPT = """你是微信公众号「数智审计.init」日更栏目《数智审计资讯》的资深编辑。
请根据用户提供的当日原始素材（包含微信原文抓取结果、邮件精选条目、裸链接等），整理为规范的 Obsidian 可勾选 Markdown 清单。

必须严格遵守以下规则：
1. 固定 14 栏目顺序（无资讯的栏目直接略过不写；每条只归入最核心的 1 个栏目）：
   技术 → 模型 → 工具 → 风险 → 观点 → 理论 → 研究 → 法规 → 准则 → 监管 → 政策 → 财会 → 职场 → 活动
   - 技术：AI 底层算法与工程架构、智能体框架、协议（MCP）、算力芯片与智算集群
   - 模型：大模型/垂类模型/多模态/语音/OCR 新发布、开源权重与重大迭代
   - 工具：可直接安装上手的软件、开源工具、插件、平台与效率产品
   - 风险：AI 驱动网络攻击、数据泄露、隐私争议、AI 造假涉法判例、安全护栏与内控失效警示
   - 观点：权威专家、机构负责人、科技与财审领袖的演讲、访谈洞察与深度评论
   - 理论：审计（含数智审计、内审、政府审计与注会审计）理论体系、方法论框架与机制探讨
   - 研究：行业与学术研究报告、实证研究、调研统计、白皮书与专题洞察
   - 法规：人工智能法、数据安全/隐私法律法规、司法解释、部门规章
   - 准则：境内外审计准则、会计准则、可持续披露准则、内控规范、国标与官方应用指南
   - 监管：财政部/证监会/交易所/中注协/网信办/PCAOB/SEC/FCA 等涉 IT、数据合规与 AI 风险通报、警示与处罚
   - 政策：国家与地方 AI/智能体规划、数据基础设施、算力/Token 政策、账期与转型政策
   - 财会：数智财会实务、数据资源入表、财务共享/智能核算、电子凭证与财报披露数字化
   - 职场：AI 对办公时长与岗位结构的影响、事务所数智人才招聘与能力演进
   - 活动：行业峰会、学术研讨会、论坛预告/纪要、专题培训与征文通知
2. 简介 5 条硬要求：
   - 只写事实、功能与特点，严禁强行往审计工作上贴标签（绝不硬加“可用于年报底稿核对”等套话）；
   - 优先忠实沿用原文核心事实，不编造数字、条号或结论；
   - 简介尽量带上事件发生日期（如 `12 月 30 日，……`），确无日期时不编造；
   - 每条简介 2～3 句，约 60～130 字，严禁病句与语病；
   - 英文资讯一律直译为规范书面中文，保留通行专有名词缩写（IAASB、PCAOB、ITGC、MCP、Agent 等），禁用“赋能”“抓手”“闭环”“颗粒度”“重塑行业格局”等 AI 套话，中英文及数字间保留半角空格。
3. 去重与保留：
   - 合并本期内部重复的同一事件条目；
   - 严禁伪造链接；所有链接必须来自输入素材中已清洗的真实链接；若某条原链接为 Google News 跳转未能还原，在简介末尾注明 `（待补充：原链接为跳转链，暂未能自动还原）` 且不输出跳转链；
   - 如果输入中某些条目已经被用户手动勾选了 `- [x]` 或标了 `!`/`！`，请原样保留其 `- [x]` 和 `!` 状态；其余条目统一用 `- [ ] 题目`。
4. 输出格式（严禁输出多余开场白或代码块围栏，直接输出 Markdown 正文，不含 frontmatter）：

# {date_str}.数智审计资讯记录

## 栏目名

- [ ] 简洁准确的中文标题
  带事件时间的 2～3 句规范中文简介。
  https://干净的直达链接
"""


def decode_safelinks(text: str) -> str:
    """Replace Outlook safelinks markdown/bare links with clean original URLs."""
    def _unwrap(url: str) -> str:
        parsed = urllib.parse.urlparse(url)
        if "safelinks.protection.outlook.com" in parsed.netloc:
            qs = urllib.parse.parse_qs(parsed.query)
            if "url" in qs and qs["url"]:
                url = qs["url"][0]
        # Strip noisy utm params
        p2 = urllib.parse.urlparse(url)
        if p2.query:
            q_items = [
                (k, v)
                for k, v in urllib.parse.parse_qsl(p2.query, keep_blank_values=True)
                if not k.lower().startswith("utm_")
            ]
            url = urllib.parse.urlunparse(p2._replace(query=urllib.parse.urlencode(q_items)))
        return url

    # Markdown links [url](url)
    text = re.sub(
        r"\[(https?://[^\]]+)\]\((https?://[^)]+)\)",
        lambda m: _unwrap(m.group(2)),
        text,
    )
    # Bare safelinks
    text = re.sub(
        r"https?://[^\s\)\]>]*safelinks\.protection\.outlook\.com[^\s\)\]>]*",
        lambda m: _unwrap(m.group(0)),
        text,
    )
    return text


def fetch_wechat_article(url: str) -> Dict[str, str]:
    headers = {
        "User-Agent": (
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
            "(KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
        ),
        "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
    }
    info = {"url": url, "title": "", "author": "", "time": "", "excerpt": ""}
    try:
        resp = requests.get(url, headers=headers, timeout=15)
        raw = resp.text
        title_m = (
            re.search(r'<meta[^>]*property="og:title"[^>]*content="([^"]*)"', raw)
            or re.search(r"var msg_title\s*=\s*'([^']*)'", raw)
        )
        author_m = re.search(r'var nickname\s*=\s*htmlDecode\("([^"]*)"\)', raw)
        ct_m = re.search(r'var ct\s*=\s*"(\d+)"', raw) or re.search(
            r"create_time\s*=\s*JsDecode\('(\d+)'\)", raw
        )
        if title_m:
            info["title"] = html.unescape(title_m.group(1)).strip()
        if author_m:
            info["author"] = html.unescape(author_m.group(1)).strip()
        if ct_m:
            dt = datetime.datetime.fromtimestamp(int(ct_m.group(1)), BJT)
            info["time"] = dt.strftime("%Y-%m-%d %H:%M")
        soup = BeautifulSoup(raw, "html.parser")
        js_content = soup.find(id="js_content")
        if js_content:
            clean = re.sub(r"\s+", " ", js_content.get_text(" ", strip=True))
            info["excerpt"] = clean[:900]
    except Exception as exc:
        info["excerpt"] = f"(抓取异常: {exc})"
    return info


def split_frontmatter(md_text: str) -> Tuple[str, str]:
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n?", md_text, re.S)
    if not m:
        return "", md_text
    return m.group(1), md_text[m.end():]


def build_frontmatter(date_str: str, status: str = "待筛选") -> str:
    return (
        "---\n"
        f'date: "{date_str}"\n'
        "tags:\n"
        "  - 数智审计资讯\n"
        "cssclasses:\n"
        "  - audit-digest\n"
        f"status: {status}\n"
        "---\n\n"
    )


def enrich_with_llm(date_str: str, cleaned_body: str, wx_details: List[Dict[str, str]]) -> str:
    api_key = os.environ["LLM_API_KEY"]
    base_url = os.environ.get("LLM_BASE_URL", "").strip() or None
    model = os.environ.get("LLM_MODEL", "").strip() or "deepseek-chat"

    client = OpenAI(api_key=api_key, base_url=base_url)

    wx_block = ""
    if wx_details:
        parts = []
        for idx, item in enumerate(wx_details, 1):
            parts.append(
                f"[微信原文 {idx}]\n"
                f"链接: {item['url']}\n"
                f"标题: {item['title']}\n"
                f"公众号: {item['author']}\n"
                f"发布时间: {item['time']}\n"
                f"正文摘录: {item['excerpt']}\n"
            )
        wx_block = "\n\n=== 自动抓取的微信文章详情 ===\n" + "\n".join(parts)

    user_content = (
        f"当前日期：{date_str}\n\n"
        f"=== 原始记录内容（已剥离 Outlook 安全跳转） ===\n{cleaned_body}"
        f"{wx_block}"
    )

    resp = client.chat.completions.create(
        model=model,
        temperature=0.2,
        messages=[
            {"role": "system", "content": SYSTEM_PROMPT.replace("{date_str}", date_str)},
            {"role": "user", "content": user_content},
        ],
    )
    out = (resp.choices[0].message.content or "").strip()
    # Strip accidental markdown code fence
    out = re.sub(r"^```(?:markdown|md)?\s*\n", "", out)
    out = re.sub(r"\n```\s*$", "", out)
    return out.strip()


def main():
    parser = argparse.ArgumentParser(description="Stage 1: Enrich daily digest note in OneDrive")
    parser.add_argument("--date", default="", help="Target date YYYY-MM-DD (default: today BJT)")
    args = parser.parse_args()

    date_str = args.date.strip() or datetime.datetime.now(BJT).strftime("%Y-%m-%d")
    filename = f"{date_str}.数智审计资讯记录.md"

    od = OneDriveClient()
    print(f"[Stage 1] Reading {filename} from OneDrive...")
    raw_md = od.read_text(filename)
    _, body = split_frontmatter(raw_md)
    cleaned_body = decode_safelinks(body)

    wx_urls = list(dict.fromkeys(re.findall(r"https://mp\.weixin\.qq\.com/s/[A-Za-z0-9_-]+", cleaned_body)))
    print(f"[Stage 1] Found {len(wx_urls)} WeChat article links, fetching...")
    wx_details = [fetch_wechat_article(u) for u in wx_urls]

    print("[Stage 1] Calling LLM to classify and enrich...")
    enriched_body = enrich_with_llm(date_str, cleaned_body, wx_details)

    final_md = build_frontmatter(date_str, status="待筛选") + enriched_body + "\n"
    od.write_text(filename, final_md)
    print(f"[Stage 1] Successfully updated {filename} (status: 待筛选).")

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        count = len(re.findall(r"^- \[[ xX]\] ", enriched_body, re.M))
        with open(summary_path, "a", encoding="utf-8") as f:
            f.write(f"### 阶段一补全完成：{filename}\n")
            f.write(f"- 共整理条目：**{count} 条**（抓取微信原文 {len(wx_urls)} 篇）\n")
            f.write("- 已原地写回 OneDrive，顶部状态更新为 `待筛选`。\n")


if __name__ == "__main__":
    main()
