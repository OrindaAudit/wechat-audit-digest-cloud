"""Stage 2: Read checked items (`- [x]`) from OneDrive, deduplicate against
the last 7 days, render ProseMirror/Dark-Mode compatible HTML (pure + mobile
one-click copy page for GitHub Pages), email pure HTML attachment + Pages link,
and update OneDrive note status to `已推送`.
"""

import argparse
import datetime
from difflib import SequenceMatcher
from email.header import Header
from email.mime.application import MIMEApplication
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
import html
import os
from pathlib import Path
import re
import smtplib
from typing import Dict, List, Optional, Tuple

from onedrive_client import OneDriveClient

BJT = datetime.timezone(datetime.timedelta(hours=8))

CATEGORIES: List[Tuple[str, str]] = [
    ("技术", "#356082"),
    ("模型", "#4E5A99"),
    ("工具", "#2B6E6B"),
    ("风险", "#A94642"),
    ("观点", "#626D3A"),
    ("理论", "#6A5482"),
    ("研究", "#805270"),
    ("法规", "#3B4A73"),
    ("准则", "#436B52"),
    ("监管", "#853B56"),
    ("政策", "#94672A"),
    ("财会", "#9E614B"),
    ("职场", "#59656D"),
    ("活动", "#7D5C43"),
]
CATEGORY_COLOR = dict(CATEGORIES)
CATEGORY_ORDER = {name: i for i, (name, _) in enumerate(CATEGORIES)}
# Backwards-compatible alias
CATEGORY_ALIASES = {"会议": "活动"}


def parse_checked_items(md_text: str) -> List[Dict]:
    """Parse all checked `- [x]` items from a daily digest markdown file."""
    items: List[Dict] = []
    current_cat: Optional[str] = None
    lines = md_text.splitlines()
    i = 0
    while i < len(lines):
        line = lines[i]
        h2 = re.match(r"^##\s+(.+?)\s*$", line)
        if h2:
            cat = h2.group(1).strip()
            current_cat = CATEGORY_ALIASES.get(cat, cat)
            i += 1
            continue

        cb = re.match(r"^-\s+\[([ xX])\]\s+(.+?)\s*$", line)
        if cb:
            checked = cb.group(1).lower() == "x"
            raw_title = cb.group(2).strip()
            # Collect following non-item, non-heading lines as summary/url
            block: List[str] = []
            i += 1
            while i < len(lines):
                nxt = lines[i]
                if re.match(r"^##\s+", nxt) or re.match(r"^-\s+\[[ xX]\]\s+", nxt):
                    break
                if nxt.strip():
                    block.append(nxt.strip())
                i += 1

            if not checked:
                continue

            important = False
            title = raw_title
            m_imp = re.match(r"^[!！]\s*(.+)$", raw_title)
            if m_imp:
                important = True
                title = m_imp.group(1).strip()

            url = ""
            summary_parts: List[str] = []
            for b in block:
                if re.match(r"^https?://\S+$", b) and not url:
                    url = b
                else:
                    summary_parts.append(b)
            summary = " ".join(summary_parts).strip()

            items.append(
                {
                    "category": current_cat or "技术",
                    "title": title,
                    "summary": summary,
                    "url": url,
                    "important": important,
                }
            )
            continue

        i += 1

    return items


def normalize_title(t: str) -> str:
    return re.sub(r"[\W_]+", "", t.lower())


def check_7day_duplicates(
    od: OneDriveClient, target_date: str, current_items: List[Dict]
) -> List[Dict]:
    """Compare current checked items against checked items in the past 7 days."""
    dt = datetime.date.fromisoformat(target_date)
    duplicates: List[Dict] = []

    past_items: List[Tuple[str, Dict]] = []
    for delta in range(1, 8):
        d_str = (dt - datetime.timedelta(days=delta)).isoformat()
        fname = f"{d_str}.数智审计资讯记录.md"
        try:
            txt = od.read_text(fname)
        except FileNotFoundError:
            continue
        for it in parse_checked_items(txt):
            past_items.append((d_str, it))

    for cur in current_items:
        cur_url = cur["url"].strip()
        cur_norm = normalize_title(cur["title"])
        for past_date, pit in past_items:
            same_url = bool(cur_url and pit["url"] and cur_url == pit["url"].strip())
            sim = SequenceMatcher(None, cur_norm, normalize_title(pit["title"])).ratio()
            if same_url or sim >= 0.72:
                duplicates.append(
                    {
                        "current_title": cur["title"],
                        "past_date": past_date,
                        "past_title": pit["title"],
                        "reason": "相同链接" if same_url else f"标题高度相似({int(sim * 100)}%)",
                    }
                )
                break

    return duplicates


def format_cn_date(date_str: str) -> str:
    dt = datetime.date.fromisoformat(date_str)
    return f"{dt.year}年{dt.month}月{dt.day}日"


def is_wechat_permanent_url(url: str) -> bool:
    return "mp.weixin.qq.com/s" in url and "signature=" not in url


def render_digest_inner_html(title_text: str, items: List[Dict]) -> str:
    """Render the ProseMirror & Dark Mode compatible inner <section>."""
    # Group items by category in fixed 14-category order, pinning important items first
    grouped: Dict[str, List[Dict]] = {}
    for it in items:
        grouped.setdefault(it["category"], []).append(it)

    ordered_cats = sorted(
        grouped.keys(), key=lambda c: CATEGORY_ORDER.get(c, 999)
    )
    for cat in ordered_cats:
        cat_items = grouped[cat]
        grouped[cat] = [x for x in cat_items if x["important"]] + [
            x for x in cat_items if not x["important"]
        ]

    # Top "重要资讯" block (only if any important item exists)
    important_items = [
        it for cat in ordered_cats for it in grouped[cat] if it["important"]
    ]
    parts: List[str] = []
    parts.append('<section style="max-width:680px;margin:0 auto;">')
    parts.append('<p style="font-size:0;line-height:0;margin:0;">&nbsp;</p>')
    parts.append(
        '<section style="padding:26px 20px 28px 20px;background-color:#FBF7EF;box-sizing:border-box;">'
    )

    # Header
    parts.append(
        '  <section style="margin-bottom:24px;padding-bottom:16px;border-bottom:1px solid #E5DCCB;">\n'
        '    <section style="margin-bottom:8px;">\n'
        '      <p style="margin:0;line-height:1.4;"><span style="color:#A0644E;font-size:12px;letter-spacing:1px;">数智审计.init ▍</span></p>\n'
        '    </section>\n'
        f'    <p style="margin:0;line-height:1.45;"><strong><span style="color:#2C2C2C;font-size:19px;letter-spacing:1px;">{html.escape(title_text)}</span></strong></p>\n'
        '  </section>'
    )

    if important_items:
        imp_lines = [
            '  <section style="margin-bottom:26px;padding-bottom:16px;border-bottom:1px dashed #DFD4C0;">',
            '    <section style="margin-bottom:10px;">',
            '      <p style="margin:0;line-height:1.4;"><strong><span style="color:#A0644E;font-size:14px;letter-spacing:2px;">重要资讯</span></strong></p>',
            '    </section>',
        ]
        for idx, it in enumerate(important_items):
            color = CATEGORY_COLOR.get(it["category"], "#356082")
            mb = "0" if idx == len(important_items) - 1 else "8px"
            esc_title = html.escape(it["title"])
            esc_cat = html.escape(it["category"])
            if is_wechat_permanent_url(it["url"]):
                title_html = (
                    f'<a href="{html.escape(it["url"])}" style="color:{color};text-decoration:none;">'
                    f'<strong><span style="color:{color};font-size:14px;">{esc_title}</span></strong></a>'
                )
            else:
                title_html = f'<strong><span style="color:{color};font-size:14px;">{esc_title}</span></strong>'
            imp_lines.append(
                f'    <section style="margin-bottom:{mb};">\n'
                f'      <p style="margin:0;line-height:1.65;"><strong><span style="background-color:{color};color:#FBF7EF;font-size:12px;">&nbsp;{esc_cat}&nbsp;</span></strong>'
                f'<span style="font-size:14px;">&nbsp;</span>{title_html}</p>\n'
                f'    </section>'
            )
        imp_lines.append("  </section>")
        parts.append("\n".join(imp_lines))

    # Category sections
    for c_idx, cat in enumerate(ordered_cats):
        color = CATEGORY_COLOR.get(cat, "#356082")
        cat_mb = "8px" if c_idx == len(ordered_cats) - 1 else "28px"
        cat_items = grouped[cat]

        sec_lines = [
            f'  <section style="margin-bottom:{cat_mb};">',
            '    <section style="margin-bottom:14px;padding-bottom:7px;border-bottom:1px solid #E8E0D2;">',
            f'      <p style="margin:0;line-height:1.3;"><strong><span style="color:{color};font-size:16px;letter-spacing:2px;">▎{html.escape(cat)}</span></strong></p>',
            '    </section>',
        ]

        for i_idx, it in enumerate(cat_items):
            item_mb = "0" if i_idx == len(cat_items) - 1 else "22px"
            bullet = "★" if it["important"] else "■"
            esc_title = html.escape(it["title"])
            esc_sum = html.escape(it["summary"])
            url = it["url"].strip()

            sec_lines.append(f'    <section style="margin-bottom:{item_mb};">')
            sec_lines.append(
                '      <section style="margin-bottom:6px;">\n'
                f'        <p style="margin:0;line-height:1.55;"><strong><span style="color:{color};font-size:15px;">{bullet}&nbsp;{esc_title}</span></strong></p>\n'
                '      </section>'
            )
            if url and is_wechat_permanent_url(url):
                sec_lines.append(
                    '      <section style="padding-left:16px;">\n'
                    f'        <p style="margin:0;line-height:1.78;"><span style="color:#4A4A4A;font-size:14px;">{esc_sum}</span>'
                    f'<a href="{html.escape(url)}" style="color:{color};text-decoration:none;"><strong><span style="color:{color};font-size:14px;">【链接】</span></strong></a></p>\n'
                    '      </section>'
                )
            else:
                sec_lines.append(
                    '      <section style="padding-left:16px;">\n'
                    f'        <p style="margin:0;line-height:1.78;"><span style="color:#4A4A4A;font-size:14px;">{esc_sum}</span></p>\n'
                    '      </section>'
                )
                if url:
                    sec_lines.append(
                        '      <section style="margin-top:10px;padding-left:16px;">\n'
                        f'        <p style="margin:0;line-height:1.55;word-break:break-all;"><span style="color:#8A7F72;font-size:12px;">{html.escape(url)}</span></p>\n'
                        '      </section>'
                    )
            sec_lines.append("    </section>")

        sec_lines.append("  </section>")
        parts.append("\n".join(sec_lines))

    # Footer
    parts.append(
        '  <section style="margin-top:26px;padding-top:14px;border-top:1px solid #E5DCCB;text-align:center;">\n'
        '    <p style="margin:0;line-height:1.4;text-align:center;"><span style="color:#A0644E;font-size:12px;letter-spacing:1px;">— 数智审计.init ▍—</span></p>\n'
        '  </section>'
    )
    parts.append("</section>")
    parts.append('<p style="font-size:0;line-height:0;margin:0;">&nbsp;</p>')
    parts.append("</section>")

    return "\n\n".join(parts)


def wrap_pure_html(title_text: str, inner_html: str) -> str:
    return (
        "<!DOCTYPE html>\n"
        '<html lang="zh-CN">\n'
        "<head>\n"
        '  <meta charset="UTF-8" />\n'
        '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n'
        f"  <title>{html.escape(title_text)}</title>\n"
        "</head>\n"
        '<body style="margin:0;padding:16px 0;background-color:#FFFFFF;">\n'
        f"{inner_html}\n"
        "</body>\n"
        "</html>\n"
    )


def wrap_mobile_copy_html(
    title_text: str, inner_html: str, duplicates: List[Dict], item_count: int
) -> str:
    dup_banner = ""
    if duplicates:
        lines = "".join(
            f"<div>• 「{html.escape(d['current_title'])}」与 {d['past_date']} 已推条目疑似重复（{d['reason']}）</div>"
            for d in duplicates
        )
        dup_banner = (
            '<div style="background:#FFF3CD;color:#7A4F01;padding:10px 14px;font-size:13px;'
            'line-height:1.5;font-family:system-ui,-apple-system,sans-serif;user-select:none;">'
            f'<strong>近 7 天查重提醒（{len(duplicates)} 条）：</strong>{lines}</div>\n'
        )

    return f"""<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>{html.escape(title_text)}</title>
</head>
<body style="margin:0;padding:0 0 28px 0;background-color:#FFFFFF;">

<div id="copy-bar" style="position:sticky;top:0;z-index:999;background:#2C2C2C;color:#FBF7EF;padding:10px 14px;display:flex;align-items:center;justify-content:space-between;gap:10px;font-family:system-ui,-apple-system,sans-serif;user-select:none;-webkit-user-select:none;box-shadow:0 2px 8px rgba(0,0,0,0.12);">
  <span style="font-size:13px;line-height:1.3;">{html.escape(title_text)}（{item_count} 条）</span>
  <button id="copy-btn" type="button" onclick="copyDigest()" style="background:#A0644E;color:#FFFFFF;border:none;border-radius:6px;padding:8px 14px;font-size:14px;font-weight:600;cursor:pointer;flex-shrink:0;">一键复制排版</button>
</div>
<div id="copy-tip" style="display:none;background:#436B52;color:#FFFFFF;text-align:center;padding:8px 12px;font-size:13px;font-family:system-ui,-apple-system,sans-serif;user-select:none;-webkit-user-select:none;"></div>
{dup_banner}
<div id="digest-root" style="padding:16px 0 0 0;">
{inner_html}
</div>

<script>
async function copyDigest() {{
  const root = document.getElementById('digest-root');
  const htmlContent = root.innerHTML.trim();
  const textContent = root.innerText.trim();
  const tip = document.getElementById('copy-tip');
  const btn = document.getElementById('copy-btn');

  let ok = false;
  if (navigator.clipboard && window.ClipboardItem) {{
    try {{
      const item = new ClipboardItem({{
        'text/html': new Blob([htmlContent], {{ type: 'text/html' }}),
        'text/plain': new Blob([textContent], {{ type: 'text/plain' }})
      }});
      await navigator.clipboard.write([item]);
      ok = true;
    }} catch (e) {{}}
  }}

  if (!ok) {{
    try {{
      const range = document.createRange();
      range.selectNodeContents(root);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      ok = document.execCommand('copy');
      sel.removeAllRanges();
    }} catch (e) {{}}
  }}

  tip.style.display = 'block';
  if (ok) {{
    tip.style.background = '#436B52';
    tip.textContent = '已复制富文本排版！请切到浏览器桌面版微信后台，长按正文框点系统「粘贴」';
    btn.textContent = '已复制 ✓';
    setTimeout(() => {{ btn.textContent = '一键复制排版'; }}, 2500);
  }} else {{
    tip.style.background = '#A94642';
    tip.textContent = '自动复制受限，请用 Chrome/Edge 打开本页再试';
  }}
}}
</script>
</body>
</html>
"""


def update_status_to_published(md_text: str) -> str:
    if re.search(r"^status:\s*.*$", md_text, re.M):
        return re.sub(r"^status:\s*.*$", "status: 已推送", md_text, count=1, flags=re.M)
    return md_text


def send_email(
    title_text: str,
    pure_html: str,
    pure_filename: str,
    pages_url: str,
    items: List[Dict],
    duplicates: List[Dict],
) -> None:
    smtp_host = os.environ.get("SMTP_HOST", "").strip()
    smtp_user = os.environ.get("SMTP_USER", "").strip()
    smtp_pass = os.environ.get("SMTP_PASS", "").strip()
    mail_to = os.environ.get("MAIL_TO", "").strip() or smtp_user
    smtp_port = int(os.environ.get("SMTP_PORT", "").strip() or "465")

    if not (smtp_host and smtp_user and smtp_pass and mail_to):
        print("[Stage 2] SMTP secrets not fully configured; skipping email.")
        return

    msg = MIMEMultipart()
    msg["From"] = smtp_user
    msg["To"] = mail_to
    msg["Subject"] = Header(f"{title_text} 排版完成（共 {len(items)} 条）", "utf-8")

    cat_counts: Dict[str, int] = {}
    for it in items:
        cat_counts[it["category"]] = cat_counts.get(it["category"], 0) + 1
    cat_summary = " / ".join(f"{k}({v})" for k, v in cat_counts.items())

    dup_html = "<p style='color:#436B52;'>✅ 近 7 天查重：无重复条目。</p>"
    if duplicates:
        dup_li = "".join(
            f"<li>「{html.escape(d['current_title'])}」与 {d['past_date']} 已推条目疑似重复（{d['reason']}）</li>"
            for d in duplicates
        )
        dup_html = f"<p style='color:#A94642;'><strong>⚠️ 近 7 天查重发现 {len(duplicates)} 条疑似重复：</strong></p><ul>{dup_li}</ul>"

    pages_block = ""
    if pages_url:
        pages_block = (
            f"<p style='margin:16px 0;'>"
            f"<a href='{html.escape(pages_url)}' style='display:inline-block;background:#A0644E;color:#FFFFFF;"
            f"padding:10px 18px;border-radius:6px;text-decoration:none;font-weight:bold;'>"
            f"点此打开手机「一键复制排版」页</a></p>"
            f"<p style='font-size:12px;color:#666;'>直达链接：{html.escape(pages_url)}</p>"
        )

    body_html = f"""
    <div style="font-family:system-ui,-apple-system,sans-serif;font-size:14px;line-height:1.6;color:#2C2C2C;">
      <h3 style="margin-top:0;">{html.escape(title_text)} 已生成</h3>
      <p><strong>收录条数：</strong>{len(items)} 条（{html.escape(cat_summary)}）</p>
      {dup_html}
      {pages_block}
      <p><strong>手机粘贴步骤：</strong>点上方按钮打开页面 → 点「一键复制排版」→ 切到手机 Chrome/Edge 桌面版微信后台 → 长按正文框点系统「粘贴」→ 保存草稿 → 回「订阅号助手」定时发表。</p>
      <p style="font-size:12px;color:#666;">附件 <code>{html.escape(pure_filename)}</code> 为纯净版 HTML（无脚本无工具栏），电脑端可直接下载打开 Ctrl+A / Ctrl+C 粘贴。</p>
    </div>
    """
    msg.attach(MIMEText(body_html, "html", "utf-8"))

    att = MIMEApplication(pure_html.encode("utf-8"), _subtype="html")
    att.add_header("Content-Disposition", "attachment", filename=pure_filename)
    msg.attach(att)

    if smtp_port == 465:
        with smtplib.SMTP_SSL(smtp_host, smtp_port, timeout=30) as server:
            server.login(smtp_user, smtp_pass)
            server.sendmail(smtp_user, [x.strip() for x in mail_to.split(",")], msg.as_string())
    else:
        with smtplib.SMTP(smtp_host, smtp_port, timeout=30) as server:
            server.starttls()
            server.login(smtp_user, smtp_pass)
            server.sendmail(smtp_user, [x.strip() for x in mail_to.split(",")], msg.as_string())
    print(f"[Stage 2] Email sent to {mail_to} with attachment {pure_filename}.")


def main():
    parser = argparse.ArgumentParser(description="Stage 2: Render checked items, publish Pages & send email")
    parser.add_argument("--date", default="", help="Note date YYYY-MM-DD (default: today BJT)")
    parser.add_argument("--title-date", default="", help="Display date YYYY-MM-DD in title (default: same as --date)")
    parser.add_argument("--skip-status-update", action="store_true", help="Do not update OneDrive status")
    args = parser.parse_args()

    date_str = args.date.strip() or datetime.datetime.now(BJT).strftime("%Y-%m-%d")
    title_date = args.title_date.strip() or date_str
    title_text = f"数智审计资讯【{format_cn_date(title_date)}】"
    filename = f"{date_str}.数智审计资讯记录.md"

    od = OneDriveClient()
    print(f"[Stage 2] Reading {filename} from OneDrive...")
    raw_md = od.read_text(filename)
    items = parse_checked_items(raw_md)
    if not items:
        raise SystemExit(f"No checked `- [x]` items found in {filename}. Aborting.")

    print(f"[Stage 2] Found {len(items)} checked items. Running 7-day dedup check...")
    duplicates = check_7day_duplicates(od, date_str, items)

    inner_html = render_digest_inner_html(title_text, items)
    pure_html = wrap_pure_html(title_text, inner_html)
    mobile_html = wrap_mobile_copy_html(title_text, inner_html, duplicates, len(items))

    docs_dir = Path("docs")
    archive_dir = docs_dir / "archive"
    archive_dir.mkdir(parents=True, exist_ok=True)

    pure_filename = f"{title_text}.html"
    (archive_dir / f"{date_str}.html").write_text(pure_html, encoding="utf-8")
    (docs_dir / "index.html").write_text(mobile_html, encoding="utf-8")
    print(f"[Stage 2] Wrote docs/index.html and docs/archive/{date_str}.html")

    pages_url = os.environ.get("PAGES_URL", "").strip()
    send_email(title_text, pure_html, pure_filename, pages_url, items, duplicates)

    if not args.skip_status_update:
        updated_md = update_status_to_published(raw_md)
        if updated_md != raw_md:
            od.write_text(filename, updated_md)
            print(f"[Stage 2] Updated {filename} status -> 已推送")

    summary_path = os.environ.get("GITHUB_STEP_SUMMARY")
    if summary_path:
        with open(summary_path, "a", encoding="utf-8") as f:
            f.write(f"### 阶段二排版完成：{title_text}\n")
            f.write(f"- 收录条目：**{len(items)} 条**\n")
            if pages_url:
                f.write(f"- 手机一键复制页：{pages_url}\n")
            if duplicates:
                f.write(f"- ⚠️ 近 7 天查重发现 **{len(duplicates)} 条**疑似重复：\n")
                for d in duplicates:
                    f.write(f"  - 「{d['current_title']}」与 {d['past_date']} 重复（{d['reason']}）\n")
            else:
                f.write("- ✅ 近 7 天查重：无重复条目。\n")


if __name__ == "__main__":
    main()
