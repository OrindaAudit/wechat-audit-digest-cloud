"""Helper to append raw daily news collected by your 08:30 collector directly
into today's OneDrive Obsidian note (`YYYY-MM-DD.数智审计资讯记录.md`).

Usage (CLI):
  python scripts/append_to_onedrive.py --file raw_news.txt [--date 2026-12-31]
"""

import argparse
import datetime
from pathlib import Path
from onedrive_client import OneDriveClient

BJT = datetime.timezone(datetime.timedelta(hours=8))


def append_news_to_onedrive(content: str, date_str: str = "") -> str:
    date_str = date_str.strip() or datetime.datetime.now(BJT).strftime("%Y-%m-%d")
    filename = f"{date_str}.数智审计资讯记录.md"
    od = OneDriveClient()
    try:
        existing = od.read_text(filename)
    except FileNotFoundError:
        existing = (
            "---\n"
            f'date: "{date_str}"\n'
            "tags:\n"
            "  - 数智审计资讯\n"
            "cssclasses:\n"
            "  - audit-digest\n"
            "status: 收集中\n"
            "---\n\n"
            f"# {date_str}.数智审计资讯记录\n"
        )
    merged = existing.rstrip() + "\n\n" + content.strip() + "\n"
    od.write_text(filename, merged)
    return filename


def main():
    parser = argparse.ArgumentParser(description="Append raw news text to today's OneDrive digest note")
    parser.add_argument("--file", required=True, help="Path to UTF-8 text/markdown file to append")
    parser.add_argument("--date", default="", help="Target date YYYY-MM-DD (default: today BJT)")
    args = parser.parse_args()

    text = Path(args.file).read_text(encoding="utf-8")
    fname = append_news_to_onedrive(text, args.date)
    print(f"Appended to OneDrive: {fname}")


if __name__ == "__main__":
    main()
