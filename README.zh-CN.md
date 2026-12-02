# chat-demo

[English](README.md) | 简体中文

> **安卓分支（非官方）**：轻量原生 Java + 系统 WebView，内置本地网页，仅接 DeepSeek 官方 API。
> 支持 Android 8.0+，需系统 WebView 105+（建议保持最新版）。安装、构建、测试范围及资源取舍见 [安卓说明](ANDROID.md)。
> [从 GitHub Releases 下载安卓 APK](https://github.com/SwordSifu/chat-demo-Android/releases/latest)。安卓安装包仅在 GitHub 分发；`pnpm android:debug` 生成本地调试 APK。

基于 DeepSeek API 的静态聊天示例。无需应用后端，浏览器直接请求配置的 API 服务。

点击 [在线体验](https://deepseek-ai.github.io/chat-demo/) 即可使用，也可以前往 [Releases](https://github.com/deepseek-ai/deepseek-chat-demo/releases) 下载压缩包，解压后双击 `index.html` 在本地使用，无需安装或构建。首次使用时，请在设置中填写 API Key。

## 运行

准备 Node.js 24+ 和 pnpm（构建脚本使用原生 TypeScript 类型擦除）：

```sh
git clone --branch android-lite https://github.com/SwordSifu/chat-demo-Android.git
cd chat-demo-Android
pnpm install
pnpm dev
```

打开 http://localhost:8090 。

生成静态产物：

```sh
pnpm build
```

产物位于 `dist/`，可部署到静态服务器，也可直接打开 `dist/index.html`。直接打开时，浏览器和 API 服务需允许 `file://` 页面的存储与跨域请求。

## 功能

- 多会话、自动标题、重命名与删除；编辑提问、重新生成和切换消息分支。
- 流式回答、深度思考、智能搜索、链接阅读与来源引用；支持停止和符合条件的继续生成。
- 附件上传、粘贴与拖拽，语音输入和回复朗读；移动端录音时输入框首行显示实时频谱。
- Markdown、代码高亮、KaTeX 公式和 Mermaid 图表。
- 简体中文与英文、浅色与深色主题、移动端布局、位置设置、历史导入导出。

## 数据

安卓 App 的 API Key 使用 Android Keystore 支持的 AES-GCM 加密存储，初始化或保存失败不会回退明文；普通网页版仍使用 localStorage 保存 Key。其余设置保存在 localStorage，会话及附件原件保存在 IndexedDB，本地数据按浏览器用户配置和站点源（origin）隔离。发送对话、上传附件和使用语音功能时，相应内容会提交给配置的 API 服务。

设置 → 数据管理可以从 ZIP 选择对话追加，本机历史不动；同版本跳过，同源异版各留一份。「覆盖恢复全部」是单独的操作。侧栏菜单可置顶，点「管理」可选几段导出。ZIP 沿用 v3，包含消息树、当前分支、已有逐回复用量和本地图片原件，不包含 API Key、设置或非图片附件原件。旧版导入子集仍会覆盖本机历史，也不还原置顶。格式和保留范围见[历史导入导出](src/services/chat/history/README.md)。

设置 → 数据管理 → 删除所有对话，会在确认后清空全部本地会话、附件原件和未发送的草稿，停止正在生成的回复并回到新对话。API Key 和其他设置保留，已上传到 API 服务的文件不受影响。

## 开发

| 命令          | 用途                |
| ------------- | ------------------- |
| `pnpm dev`    | 启动开发服务器      |
| `pnpm build`  | 构建到 `dist/`      |
| `pnpm type`   | TypeScript 类型检查 |
| `pnpm lint`   | oxlint 检查         |
| `pnpm format` | oxfmt 格式化        |

[rspack.config.ts](rspack.config.ts) 连接 `https://api.deepseek.com`。本安卓分支仅支持官方服务，CSP 和原生网络策略不允许任意第三方 API；保留的构建配置工厂不代表支持多服务商。

聊天默认使用 `deepseek-flash`，通过 Anthropic 兼容的 Messages / Files API 通信；语音使用 ASR / TTS 接口。请求使用搜索、链接阅读、标题和 `latest_reminder` 等扩展，接入服务需支持相应能力。附件实际支持的格式以服务端校验为准。

```text
src/
  app/                 应用布局、主题与全局样式
  components/          聊天、设置、Markdown 等界面组件
  i18n/                中英文文案
  services/
    api/               API 请求、SSE 与协议类型
    chat/              会话、消息分支、本地存储与历史导入导出
    markdown/          Markdown 解析、代码高亮与图表
    speech/            录音与朗读
  utils/               通用工具
```

## 许可证

[MIT](LICENSE)。构建会将许可证复制到 `dist/LICENSE`，分发时请一并保留；第三方依赖遵循各自的许可证。
