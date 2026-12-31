"""One-time local OAuth helper to obtain ONEDRIVE_REFRESH_TOKEN for personal OneDrive.

Usage:
  python scripts/auth_onedrive.py --client-id <YOUR_AZURE_APP_CLIENT_ID>
"""

import argparse
import http.server
import threading
import urllib.parse
import webbrowser
import requests

REDIRECT_URI = "http://localhost:8765/callback"
AUTH_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize"
TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
SCOPE = "offline_access Files.ReadWrite"


def main():
    parser = argparse.ArgumentParser(description="Obtain OneDrive Refresh Token")
    parser.add_argument("--client-id", required=True, help="Azure App Registration Client ID")
    parser.add_argument("--client-secret", default="", help="Optional Client Secret (not needed for Public Client)")
    args = parser.parse_args()

    result = {}
    done = threading.Event()

    class CallbackHandler(http.server.BaseHTTPRequestHandler):
        def do_GET(self):
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            if "code" in qs:
                result["code"] = qs["code"][0]
                self.send_response(200)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write("<h3>授权成功！可以关闭此页面，回到终端复制 Refresh Token。</h3>".encode("utf-8"))
            else:
                result["error"] = qs.get("error_description", ["Unknown error"])[0]
                self.send_response(400)
                self.send_header("Content-Type", "text/html; charset=utf-8")
                self.end_headers()
                self.wfile.write(f"<h3>授权失败：{result['error']}</h3>".encode("utf-8"))
            done.set()

        def log_message(self, format, *a):
            pass

    server = http.server.HTTPServer(("127.0.0.1", 8765), CallbackHandler)
    t = threading.Thread(target=server.serve_forever, daemon=True)
    t.start()

    params = {
        "client_id": args.client_id,
        "response_type": "code",
        "redirect_uri": REDIRECT_URI,
        "response_mode": "query",
        "scope": SCOPE,
    }
    url = f"{AUTH_URL}?{urllib.parse.urlencode(params)}"
    print("\n请在浏览器中登录你的个人微软账号（OneDrive 所在账号）并同意授权：")
    print(url)
    webbrowser.open(url)

    done.wait(timeout=300)
    server.shutdown()

    if "code" not in result:
        raise SystemExit(f"授权未完成：{result.get('error', '超时')}")

    data = {
        "client_id": args.client_id,
        "grant_type": "authorization_code",
        "code": result["code"],
        "redirect_uri": REDIRECT_URI,
        "scope": SCOPE,
    }
    if args.client_secret:
        data["client_secret"] = args.client_secret

    resp = requests.post(TOKEN_URL, data=data, timeout=30)
    resp.raise_for_status()
    payload = resp.json()

    print("\n" + "=" * 60)
    print("获取成功！请把以下值存入 GitHub 仓库的 Settings -> Secrets -> Actions：")
    print(f"ONEDRIVE_CLIENT_ID     = {args.client_id}")
    print(f"ONEDRIVE_REFRESH_TOKEN = {payload['refresh_token']}")
    print("=" * 60 + "\n")


if __name__ == "__main__":
    main()
