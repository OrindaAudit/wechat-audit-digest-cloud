# 数智审计资讯 · 云端手机日更工作流（OneDrive + GitHub Actions + 一键复制页）

专为微信公众号「数智审计.init」日更栏目设计的**纯手机端闭环方案**：
- **数据底座不变**：继续沿用 Obsidian + `remotely-save`（OneDrive 同步）；
- **阶段 1A（每日定时自动搜集并写入，`status: 收集中`）**：`.github/workflows/stage1_enrich.yml` 每日 08:30 自动搜集（侧重中国国内与审计科技）并与 Obsidian 当日已有内容合并整理格式，写入 OneDrive 时 **`status` 保持为 `收集中`**，方便你白天随时继续往里贴链接；
- **阶段 1B（手动一键整理为待筛选，`status: 待筛选`）**：`.github/workflows/stage1_organize.yml` 仅由你手动触发（GitHub Actions 或手机桌面图标），不重复搜集全网新闻，专门抓取你白天新贴入的微信文章、去重并整理格式，将 `status` 切换为 **`待筛选`**；
- **阶段二（手机桌面图标一键排版推送，`status: 已推送`）**：`.github/workflows/stage2_publish.yml` 仅提取你在手机 Obsidian 勾选的 `- [x]`（含 `!` 重要标星）条目，自动完成近 7 天查重，生成：
  1. **GitHub Pages 手机一键复制页**（`docs/index.html`，固定网址，内置悬浮「一键复制排版」按钮）；
  2. **纯净版 `.html` 附件**，连同一键复制页直达链接和查重结果一并发送到你邮箱；
  3. 自动将 OneDrive 当日记录顶部 `status` 更新为 `已推送`。

---

## 一、5 分钟部署步骤

### 第 1 步：新建 GitHub 仓库并开启 Pages
1. 在 GitHub 新建一个仓库（例如 `wechat-audit-digest-cloud`，**注意**：如使用免费版 GitHub Pages，仓库需设为 **Public**，因为生成的仅是当天要公开发布的资讯排版 HTML，不包含任何密钥或未选中的草稿）。
2. 把本目录推送到 `main` 分支：
   ```bash
   git init -b main
   git add .
   git commit -m "init: wechat audit digest cloud workflow"
   git remote add origin https://github.com/<你的用户名>/wechat-audit-digest-cloud.git
   git push -u origin main
   ```
3. 打开仓库 **Settings → Pages**：
   - Source 选 **Deploy from a branch**
   - Branch 选 **`main`**，目录选 **`/docs`**，点 **Save**。
   - 几分钟后你的固定预览页地址即生效：`https://<你的用户名>.github.io/wechat-audit-digest-cloud/`。

---

### 第 2 步：一次性获取 OneDrive Refresh Token（只需在电脑做 1 次）
1. 登录 [Azure Portal - 应用注册](https://portal.azure.com/#view/Microsoft_AAD_RegisteredApps/ApplicationsListBlade)，点击 **新注册**：
   - 名称随便填（如 `ObsidianDigestSync`）；
   - 受支持的账户类型选 **仅个人 Microsoft 账户**；
   - 重定向 URI：平台选 **公共客户端/本机（移动和桌面）**，地址填 `http://localhost:8765/callback`；
   - 点击注册，记下 **应用程序（客户端）ID**（即 `ONEDRIVE_CLIENT_ID`）。
2. 进入左侧 **API 权限 → 添加权限 → Microsoft Graph → 委托的权限**，勾选：
   - `Files.ReadWrite`
   - `offline_access`
3. 在电脑终端执行一次性授权脚本，浏览器登录你的 OneDrive 个人微软账号：
   ```bash
   pip install requests
   python scripts/auth_onedrive.py --client-id <你的CLIENT_ID>
   ```
   终端会打印出 `ONEDRIVE_REFRESH_TOKEN`，复制保存。

---

### 第 3 步：在 GitHub 仓库配置 Secrets
打开仓库 **Settings → Secrets and variables → Actions → New repository secret**，逐项添加：

| Secret 名称 | 是否必填 | 说明与示例 |
| :--- | :---: | :--- |
| `ONEDRIVE_CLIENT_ID` | 必填 | 第 2 步获取的 Azure 应用 Client ID |
| `ONEDRIVE_REFRESH_TOKEN` | 必填 | 第 2 步脚本打印的 Refresh Token |
| `ONEDRIVE_DIR` | 可选 | 默认 `应用/remotely-save/ObsidianHan/8 公众号/8-1 数智审计资讯记录`，路径不同时再填 |
| `LLM_API_KEY` | 阶段一必填 | 复用你现有搜集脚本的大模型 API Key |
| `LLM_BASE_URL` | 阶段一可选 | OpenAI 兼容接口地址，如 DeepSeek 填 `https://api.deepseek.com` |
| `LLM_MODEL` | 阶段一可选 | 模型名，默认 `deepseek-chat`（也可用 `gemini-2.5-flash` 等 OpenAI 兼容名） |
| `SMTP_HOST` | 发邮件必填 | 如 QQ 邮箱 `smtp.qq.com`、163 邮箱 `smtp.163.com`、Outlook `smtp.office365.com` |
| `SMTP_PORT` | 可选 | 默认 `465`（SSL）；如用 STARTTLS 填 `587` |
| `SMTP_USER` | 发邮件必填 | 发件邮箱账号 |
| `SMTP_PASS` | 发邮件必填 | 邮箱授权码（非登录密码） |
| `MAIL_TO` | 可选 | 收件邮箱，留空默认发给 `SMTP_USER` 自己 |

---

### 第 4 步：Android 手机桌面放一个「一键排版」图标（方式 2）
1. 在 GitHub 生成一个仅限本仓库 Actions 权限的 Fine-grained Token：
   - 打开 [GitHub Fine-grained PAT](https://github.com/settings/personal-access-tokens/new)
   - Repository access 选 **Only select repositories** → 选本仓库
   - Permissions → Repository permissions → **Actions** 选 **Read and write**
   - 生成并复制 `github_pat_...`。
2. 在 Android 手机安装免费开源的 **HTTP Shortcuts**（Google Play / F-Droid 均可下载）：
   - 点右下角 `+` 新建快捷方式，名称填 **`一键排版推送`**
   - **Method**：`POST`
   - **URL**：`https://api.github.com/repos/<你的用户名>/wechat-audit-digest-cloud/actions/workflows/stage2_publish.yml/dispatches`
   - **Request Headers** 添加 3 条：
     - `Accept`: `application/vnd.github+json`
     - `Authorization`: `Bearer <你的github_pat_...>`
     - `X-GitHub-Api-Version`: `2022-11-28`
   - **Request Body**（Content-Type 选 `application/json`）：
     ```json
     {"ref":"main"}
     ```
   - 长按该快捷方式 → **放置到主屏幕**。
3. 同理再建一个 **`整理为待筛选`** 图标，把 URL 里的 `stage2_publish.yml` 换成 **`stage1_organize.yml`** 即可随时手动触发整理并切换为 `待筛选` 模式。

---

## 二、把现有 8:30 搜集脚本对接到 OneDrive（可选）

如果你希望每天 8:30 的搜集脚本不再只发邮件，而是直接追加到当天 OneDrive 的 Obsidian 记录末尾：
1. 把本仓库的 `scripts/onedrive_client.py` 和 `scripts/append_to_onedrive.py` 拷到现有搜集仓库（并配上 `ONEDRIVE_CLIENT_ID` 和 `ONEDRIVE_REFRESH_TOKEN`）；
2. 在现有搜集脚本生成当日新闻文本后，增加一行调用：
   ```python
   from append_to_onedrive import append_news_to_onedrive
   append_news_to_onedrive(news_markdown_text)
   ```
3. 取消本仓库 `.github/workflows/stage1_enrich.yml` 中的 `schedule: - cron: "40 0 * * *"` 注释，每天北京时间 08:40 就会自动把“你贴的微信链接 + 08:30 搜集的新闻”合并整理成待勾选清单写回 OneDrive！

---

## 三、日常手机端极简流程
1. 随时在手机 Obsidian 当日记录里贴链接，等 08:40 自动整理（或点桌面「阶段一整理」图标）；
2. 在手机 Obsidian 里勾选 `- [x]`（重要条目加 `!`），点同步；
3. 点手机桌面 **「一键排版推送」** 图标；
4. 约 20～30 秒后打开邮箱：
   - **手机发稿**：点邮件里的「一键复制排版页」→ 点按钮复制 → 切手机 Chrome/Edge 桌面版微信后台长按系统「粘贴」存草稿 → 回「订阅号助手」定时发；
   - **电脑发稿**：直接下载邮件附件里的纯净版 `.html`，浏览器打开 `Ctrl+A` → `Ctrl+C` 粘贴。
