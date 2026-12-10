# switchyard-model-claude

Install: `/plugin install switchyard-model-claude --marketplace ExtReMLapin/switchyard-model-claude`

**Switch Claude Code to a local LLM server, live, from `/model`.**
A Claude Code mod for llama.cpp, vLLM or any server that speaks the Anthropic `/v1/messages` API. Voice and web search stay on your Claude account.

Type `/endpoint` for the menu: add a server by URL, then pick a model to switch to it live. `/endpoint help` lists the text commands.

Claude Code does not let a mod add rows to the `/model` picker, so local models are chosen in `/endpoint`, or suggested as you type `/model` (completion rows). Nothing is written to `settings.json`.

MIT
