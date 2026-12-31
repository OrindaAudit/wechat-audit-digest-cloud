"""Microsoft Graph API client for reading/writing personal OneDrive files."""

import os
import urllib.parse
from typing import Dict, List, Optional
import requests


TOKEN_URL = "https://login.microsoftonline.com/consumers/oauth2/v2.0/token"
GRAPH_BASE = "https://graph.microsoft.com/v1.0"


class OneDriveClient:
    def __init__(
        self,
        client_id: Optional[str] = None,
        refresh_token: Optional[str] = None,
        client_secret: Optional[str] = None,
        base_dir: Optional[str] = None,
    ):
        self.client_id = client_id or os.environ["ONEDRIVE_CLIENT_ID"]
        self.refresh_token = refresh_token or os.environ["ONEDRIVE_REFRESH_TOKEN"]
        self.client_secret = client_secret or os.environ.get("ONEDRIVE_CLIENT_SECRET", "")
        self.base_dir = (
            base_dir
            or os.environ.get(
                "ONEDRIVE_DIR",
                "应用/remotely-save/ObsidianHan/8 公众号/8-1 数智审计资讯记录",
            )
        ).strip("/")
        self._access_token: Optional[str] = None

    def _get_token(self) -> str:
        if self._access_token:
            return self._access_token
        data = {
            "client_id": self.client_id,
            "grant_type": "refresh_token",
            "refresh_token": self.refresh_token,
            "scope": "offline_access Files.ReadWrite",
        }
        if self.client_secret:
            data["client_secret"] = self.client_secret
        resp = requests.post(TOKEN_URL, data=data, timeout=30)
        if not resp.ok:
            raise RuntimeError(
                f"Failed to refresh OneDrive token ({resp.status_code}): {resp.text}"
            )
        payload = resp.json()
        self._access_token = payload["access_token"]
        return self._access_token

    def _headers(self, extra: Optional[Dict[str, str]] = None) -> Dict[str, str]:
        headers = {"Authorization": f"Bearer {self._get_token()}"}
        if extra:
            headers.update(extra)
        return headers

    def _encode_path(self, rel_path: str) -> str:
        full = f"{self.base_dir}/{rel_path.lstrip('/')}" if rel_path else self.base_dir
        return "/".join(urllib.parse.quote(seg, safe="") for seg in full.split("/") if seg)

    def list_files(self) -> List[Dict]:
        encoded = self._encode_path("")
        url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/children?$top=200"
        resp = requests.get(url, headers=self._headers(), timeout=30)
        resp.raise_for_status()
        return resp.json().get("value", [])

    def read_text(self, filename: str) -> str:
        encoded = self._encode_path(filename)
        url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/content"
        resp = requests.get(url, headers=self._headers(), timeout=30)
        if resp.status_code == 404:
            raise FileNotFoundError(f"OneDrive file not found: {self.base_dir}/{filename}")
        resp.raise_for_status()
        resp.encoding = "utf-8"
        return resp.text

    def write_text(self, filename: str, content: str) -> None:
        encoded = self._encode_path(filename)
        url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/content"
        resp = requests.put(
            url,
            headers=self._headers({"Content-Type": "text/plain; charset=utf-8"}),
            data=content.encode("utf-8"),
            timeout=30,
        )
        resp.raise_for_status()
