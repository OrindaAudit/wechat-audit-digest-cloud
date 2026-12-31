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
            or os.environ.get("ONEDRIVE_DIR", "").strip()
            or "Apps/remotely-save/ObsidianHan/8 公众号/8-1 数智审计资讯记录"
        ).strip("/")
        self._resolved_base_dir: Optional[str] = None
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

    def _candidate_dirs(self) -> List[str]:
        if self._resolved_base_dir:
            return [self._resolved_base_dir]
        cands = [self.base_dir]
        if self.base_dir.startswith("Apps/"):
            cands.append("应用/" + self.base_dir[len("Apps/"):])
        elif self.base_dir.startswith("应用/"):
            cands.append("Apps/" + self.base_dir[len("应用/"):])
        return cands

    def _encode_full(self, base: str, rel_path: str) -> str:
        full = f"{base}/{rel_path.lstrip('/')}" if rel_path else base
        return "/".join(urllib.parse.quote(seg, safe="") for seg in full.split("/") if seg)

    def list_files(self) -> List[Dict]:
        last_err = None
        for base in self._candidate_dirs():
            encoded = self._encode_full(base, "")
            url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/children?$top=200"
            resp = requests.get(url, headers=self._headers(), timeout=30)
            if resp.status_code == 404:
                last_err = resp
                continue
            resp.raise_for_status()
            self._resolved_base_dir = base
            return resp.json().get("value", [])
        raise FileNotFoundError(f"OneDrive dir not found: {self.base_dir} ({last_err})")

    def read_text(self, filename: str) -> str:
        for base in self._candidate_dirs():
            encoded = self._encode_full(base, filename)
            url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/content"
            resp = requests.get(url, headers=self._headers(), timeout=30)
            if resp.status_code == 404:
                continue
            resp.raise_for_status()
            self._resolved_base_dir = base
            resp.encoding = "utf-8"
            return resp.text
        raise FileNotFoundError(f"OneDrive file not found: {self.base_dir}/{filename}")

    def write_text(self, filename: str, content: str) -> None:
        base = self._resolved_base_dir or self.base_dir
        encoded = self._encode_full(base, filename)
        url = f"{GRAPH_BASE}/me/drive/root:/{encoded}:/content"
        resp = requests.put(
            url,
            headers=self._headers({"Content-Type": "text/plain; charset=utf-8"}),
            data=content.encode("utf-8"),
            timeout=30,
        )
        resp.raise_for_status()
