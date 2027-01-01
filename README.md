<a name="readme-top"></a>

<p align="center">
  <a href="https://prime.app"><img src="src/assets/logo/prime-logo-dark.png" alt="Prime" width="360"></a>
</p>

<p align="center">
    <b>Prime:</b> A real AI assistant that lives in your pocket, not in the cloud.<br />
    See, hear, search, and remember - powered by models running right on your phone.
</p>

<p align="center">
  <a href="https://github.com/SirCollins-Agency/Prime/releases/latest/download/Prime.apk" target="_blank">
    <img src="https://img.shields.io/badge/Download%20APK-Prime-4CE8D5?style=for-the-badge&logo=android&logoColor=111020" alt="Download APK">
  </a>
</p>

<p align="center">
  <a href="https://github.com/SirCollins-Agency/Prime/discussions" target="_blank">
      <img src="https://img.shields.io/badge/discussions-GitHub-222628?style=flat&logo=github" alt="GitHub Discussions">
  </a> |
  <a href="https://github.com/SirCollins-Agency/Prime/blob/main/LICENSE" target="_blank">
      <img src="https://img.shields.io/static/v1?label=license&message=GPLv3&color=white" alt="License">
  </a>
</p>

<p align="center">
👉 <b>Download APK:</b> <a href="https://github.com/SirCollins-Agency/Prime/releases/latest/download/Prime.apk" target="_blank">Download the latest Prime APK</a>
</p>

---

### Product Overview

Prime brings a **local-first** AI assistant to your phone. Intelligence should be private, instant, and available on every device you own, with all the context you want it to have.

Mobile devices, even the most cutting edge, are quite limited in the models they can run before they overheat or run out of memory, so Prime takes a hybrid approach: **your phone is the agent harness**, and the model can live wherever makes sense for you. Run a small language model (SLM) right on the device, pair over your network with LM Studio, a compatible desktop/server instance, or llama.cpp, or connect to the cloud provider you already use. Wherever the tokens come from, your tools, documents, and chats stay on your device and run with the same care and token efficiency.

Just want private, offline chat? Import a GGUF model and you're done. Want more, like long-horizon research, document generation, or recurring background jobs? Point the app at on-premise compute or the cloud and keep going. Either way, your data is what makes your AI useful, and it never leaves your phone unless you decide it should.

### Identity

Prime uses the **Adaptive Aperture** identity: an aperture-shaped mark that shifts between luminous cyan and deep blue, paired with a tightly cropped wordmark that adapts to light and dark surfaces. All vector sources, platform icons, in-app logos, and document/PDF export marks are generated from the same source by `scripts/generateBrandAssets.py`.

### See it in action

<table>
  <tr>
    <td width="33%" align="center" valign="top">
      <video src="https://github.com/user-attachments/assets/8ce6794f-0d4e-4bba-b854-83f10159dfc8" width="100%" muted loop playsinline></video>
      <br /><b>Default Assistant</b><br />
      <sub>Set Prime as your phone's assistant and ask about whatever is on screen, by voice or text.</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <video src="https://github.com/user-attachments/assets/2529a9ea-1be6-4ef4-9195-6f8bfffeddf2" width="100%" muted loop playsinline></video>
      <br /><b>Ask with Prime</b><br />
      <sub>Select text in any app and polish, summarize or explain it from the selection toolbar.</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <video src="https://github.com/user-attachments/assets/025ef147-083d-4d05-9737-80b2d968065e" width="100%" muted loop playsinline></video>
      <br /><b>Background jobs</b><br />
      <sub>Recurring tasks that run on schedule, even with the app closed, and notify you when done.</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <video src="https://github.com/user-attachments/assets/a8cdb6fa-bcc5-4b5b-8223-d28c2f5d865b" width="100%" muted loop playsinline></video>
      <br /><b>Chat with your documents</b><br />
      <sub>On-device RAG over PDFs, Word, Excel and more. Embedding, vector db, and reranking all fully on device.</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <video src="https://github.com/user-attachments/assets/d8fb22c9-3fe8-40e8-ba3c-43bcd06e98af" width="100%" muted loop playsinline></video>
      <br /><b>Agentic web search</b><br />
      <sub>Search, open and read pages, then answer with citations.</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <video src="https://github.com/user-attachments/assets/ffd523eb-5954-4414-881e-b6b6e1f91e1d" width="100%" muted loop playsinline></video>
      <br /><b>Document generation</b><br />
      <sub>Turn a conversation into a Word, PDF, PowerPoint or text file.</sub>
    </td>
  </tr>
  <tr>
    <td width="33%" align="center" valign="top">
      <img src="images/demos/memories.png" width="100%" alt="Memory system" />
      <br /><b>Memory</b><br />
      <sub>Remembers what you tell it, globally or per workspace, and recalls it when relevant.</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="images/demos/hf-browser.png" width="100%" alt="Browse Hugging Face directly" />
      <br /><b>Model browser and importer</b><br />
      <sub>Browse Hugging Face, import local GGUF files, or download from a direct URL with fit badges for your phone.</sub>
    </td>
    <td width="33%" align="center" valign="top">
      <img src="images/demos/export-chats.png" width="100%" alt="Export Chats" />
      <br /><b>Export chats</b><br />
      <sub>PDF with images, Markdown, JSON or plain text.</sub>
    </td>
  </tr>
</table>

### Features

**Models**

- **On-device LLM inference** - Run GGUF models locally with [llama.rn](https://github.com/mybigday/llama.rn) (llama.cpp for React Native). Works with no signal at all.
- **Flexible GGUF import** - Import a GGUF file from your phone through the Android document picker (SAF) or open a direct URL. Files are validated, progress is shown, and imports are installed atomically.
- **Reliable downloads** - Persistent, resumable downloads with pause, cancel and retry, storage checks, validation, and automatic retry on supported connections.
- **On-device vision** - Attach images and chat about them using multimodal models, fully offline.
- **Hugging Face model browser** - Discover, download, and manage models without leaving the app, with a fit badge that tells you whether a model will run well on your phone.
- **Tuned to your device** - Context windows and capabilities scale to your phone's RAM; prompts are budgeted so the reply always fits inside the window, and the KV cache is preserved between turns.
- **Connect to a server instance** - Pair with a compatible desktop or server instance for full workspace and document chat.
- **Bring your own provider** - Ollama, LM Studio, OpenRouter, Anthropic, OpenAI, or any OpenAI-compatible API, with automatic model discovery and prompt caching where the provider supports it.

**Everywhere on your phone**

- 🤖 **Default Assistant** - Make Prime your phone's default digital assistant and invoke it from any app. A translucent overlay opens over what you're doing so you can talk or type, optionally share a screenshot of the screen with vision models, and save the conversation as a thread. Set it up under Settings › Special tools › Device Assistant.
- 📝 **Ask with Prime** - Select text in any app and it appears in the selection toolbar. Polish, shorten, fix grammar or make it formal, or summarize, pull key points, explain and research what you're reading - with the model you chose, not the OEM assistant. Edits are ephemeral; summaries are saved as threads. Switch it off under Settings › Special tools.
- 📤 **Share to Prime** - Send photos, documents and links from any app straight into a chat. Links are scraped, documents are parsed, and the empty thread suggests what to do with them.
- ⏰ **Scheduled jobs** - Ask for a recurring task (a morning news digest, a weekly check-in) and the assistant runs it on schedule, even in the background.
- 🔔 **Lock-screen notifications** - Get notified when a reply finishes while your phone is locked.

**Chat**

- 🎙️ **Voice input** - Tap the mic and talk. Speech-to-text uses your phone's native recognition and keeps up with natural pauses.
- 🧠 **Memory** - A basic manually managed memory system, globally or per workspace, and recalls it when relevant.
- 🛠️ **Built-in tools** - Web search, web page reading, summarization, location, time, calendar reading and creation, drafting emails or texts, creating files and scheduling jobs. Smart tool selection picks the right one so small models keep a workable context window.
- 📎 **Documents** - Attach PDFs, Word, Excel, PowerPoint, text and more. On-device models retrieve the relevant passages with on device embedding and reranking for a local vector database.
- 📄 **Create documents** - Generate Word, PDF, PowerPoint and text files from a conversation.
- 💾 **Chat export** - PDF (images included), Markdown, JSON, or plain text.
- ✨ **Familiar UX** - Chain-of-thought display, citations, fork and retry, auto-named threads, and more.
- 🔒 **Privacy-first** - Your data, documents, and chat stays on your device.

### Supported Providers

| Provider | Type |
|----------|------|
| On-device (GGUF via [llama.rn](https://github.com/mybigday/llama.rn)) | Local inference, works offline |
| Compatible instance (for example, an AnythingLLM desktop/server instance) | Your own desktop or server (LAN/remote) |
| [Ollama](https://github.com/ollama/ollama) | Local/remote |
| [LM Studio](https://lmstudio.ai) | Local/remote |
| [LocalAI](https://github.com/mudler/LocalAI) | Local/remote |
| [Lemonade](https://github.com/lemonade-sdk/lemonade) | Local/remote |
| [llmman](https://github.com/llmmanorg/llmman) | Local/remote |
| [LiteLLM](https://github.com/BerriAI/litellm) | Local/remote |
| ChatGPT ([Sign in with ChatGPT](https://learn.chatgpt.com/docs/sign-in-with-chatgpt)) | Subscription - uses your ChatGPT Plus or Pro plan (experimental) |
| Anthropic | Cloud |
| AWS Bedrock | Cloud |
| DeepSeek | Cloud |
| Fireworks AI | Cloud |
| Gemini | Cloud |
| MiniMax | Cloud |
| Moonshot AI | Cloud |
| Novita AI | Cloud |
| OpenAI | Cloud |
| OpenRouter | Cloud |
| Together AI | Cloud |
| xAI | Cloud |
| Any OpenAI-compatible API | Cloud/local |

### Supported Operating Systems

- [x] Android
- [ ] iOS

## 🛠️ Development

Setup, on-device runtime notes, release builds and the project layout live in [DEVELOPMENT.md](./DEVELOPMENT.md).

## 👋 Contributing

- Create issues for bugs or feature requests
- PRs are welcome - please follow existing code style and run `yarn lint` before submitting

## 🔗 Related Projects

- **[llama.rn](https://github.com/mybigday/llama.rn):** For running models on mobile platforms - we use this & it is great!
- **[Upstream AnythingLLM](https://github.com/Mintplex-Labs/anything-llm):** The original desktop/server project and compatible instance protocol that Prime interoperates with.

## Attribution and License

Prime is a derivative of **AnythingLLM Mobile**, originally developed by Mintplex Labs and licensed under the GNU General Public License v3.0 or later. Upstream copyright, license, and attribution notices are preserved. Earlier releases of the upstream project were published under the MIT License and remain available under those terms.

This project is licensed under the [GNU General Public License v3.0 or later](./LICENSE). Contributors are asked to sign the [Contributor License Agreement](./CLA.md) - a bot will prompt you on your first pull request.

<div align="right">

[![][back-to-top]](#readme-top)

</div>

---

Copyright © 2025 Mintplex Labs (upstream AnythingLLM Mobile). Prime modifications and branding are provided under the same GPLv3 license. <br />
This project is licensed under the [GNU General Public License v3.0 or later](./LICENSE). <br />
Contributors must sign our [Contributor License Agreement](./CLA.md) - a bot will prompt you on your first pull request.

<!-- LINK GROUP -->

[back-to-top]: https://img.shields.io/badge/-BACK_TO_TOP-222628?style=flat-square
