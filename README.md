# chat-demo

English | [简体中文](README.zh-CN.md)

> **Unofficial Android fork:** a small Java/system-WebView container with local assets and the official DeepSeek API only.
> Android 8.0+ with WebView 105+ (keep it updated). See [Android build, privacy and verification notes](ANDROID.md).
> [Download the Android APK from GitHub Releases](https://github.com/SwordSifu/chat-demo-Android/releases/latest). Android builds are distributed only on GitHub. `pnpm android:debug` builds a local debug APK.

A static chat demo powered by the DeepSeek API. No application backend is required: the browser connects directly to the configured API service.

You can [try the app online](https://deepseek-ai.github.io/chat-demo/) or download the archive from [Releases](https://github.com/deepseek-ai/deepseek-chat-demo/releases), extract it, and double-click `index.html` to use it locally without installation or a build. Enter your API key in Settings before your first chat.

## Getting started

Install Node.js 24+ and pnpm (the build entry uses native TypeScript type stripping), then run:

```sh
git clone --branch android-lite https://github.com/SwordSifu/chat-demo-Android.git
cd chat-demo-Android
pnpm install
pnpm dev
```

Open http://localhost:8090.

To build the static site:

```sh
pnpm build
```

The output is written to `dist/`. Deploy it to a static web server or open `dist/index.html` directly. Opening the file directly requires browser support for storage on `file://` pages and an API service that permits their cross-origin requests.

## Features

- Multiple conversations with automatic titles, renaming, and deletion; edit prompts, regenerate replies, and switch between message branches.
- Streaming replies, deep thinking, smart search, link reading, and source citations; stop generation or continue eligible replies.
- Upload, paste, or drag and drop attachments; use voice input and read replies aloud. A live audio spectrum appears in the first row of the input area while recording on mobile.
- Markdown, syntax highlighting, KaTeX math, and Mermaid diagrams.
- Simplified Chinese and English, light and dark themes, mobile layouts, location settings, and chat history import and export.

## Data and storage

In the Android app, your API key is encrypted using an Android Keystore-backed AES-GCM key, with no plaintext fallback on failure. The ordinary web build still stores its API key in localStorage. Other settings use localStorage. Conversations and original attachments are stored in IndexedDB. Local data is isolated by browser profile and site origin. Sending messages, uploading attachments, and using speech features sends the relevant content to the configured API service.

Select chats from a history ZIP in Settings → Data and add them without replacing local history. An identical version is skipped; a different version of the same chat is kept separately. **Restore and replace all** is a separate action. Pin chats from their menus, or use **Manage** in the sidebar to export only selected chats. Archives use ZIP v3 and contain the message tree, current branch, available per-reply usage, and locally available original images, but not API keys, settings, or original non-image attachments. Older builds still replace everything when importing a ZIP and do not restore pins. See the [history format notes (Chinese)](src/services/chat/history/README.md).

Settings → Data → Delete all chats clears all local conversations, original attachments, and unsent drafts after confirmation. It stops ongoing replies and returns to a new chat. Your API key and settings are preserved; files already uploaded to the API service are not deleted.

## Development

| Command       | Description                  |
| ------------- | ---------------------------- |
| `pnpm dev`    | Start the development server |
| `pnpm build`  | Build into `dist/`           |
| `pnpm type`   | Run TypeScript type checks   |
| `pnpm lint`   | Lint with oxlint             |
| `pnpm format` | Format with oxfmt            |

[rspack.config.ts](rspack.config.ts) connects to `https://api.deepseek.com`. This Android fork supports the official service only: CSP and native networking reject arbitrary third-party API origins. The retained config factory does not imply multi-provider support.

Chat uses `deepseek-flash` by default through Anthropic-compatible Messages / Files APIs. Speech features use ASR / TTS endpoints. Requests include extensions for search, link reading, titles, and `latest_reminder`, so the configured service must support the corresponding capabilities. Supported attachment formats are determined by server-side validation.

```text
src/
  app/                 Application layout, themes, and global styles
  components/          Chat, settings, Markdown, and other UI components
  i18n/                English and Chinese translations
  services/
    api/               API requests, SSE, and protocol types
    chat/              Conversations, message branches, storage, and history import/export
    markdown/          Markdown parsing, syntax highlighting, and diagrams
    speech/            Audio recording and read-aloud playback
  utils/               Shared utilities
```

## License

[MIT](LICENSE). The build copies the license to `dist/LICENSE`; include it when distributing the app. Third-party dependencies are subject to their own licenses.
