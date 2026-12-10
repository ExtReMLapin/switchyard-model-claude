# switchyard-model-claude

Install: `/plugin install switchyard-model-claude --marketplace ExtReMLapin/switchyard-model-claude`

**Switch Claude Code to a local LLM server, live, from `/model`.**
A Claude Code mod for llama.cpp, vLLM or any server that speaks the Anthropic `/v1/messages` API. Voice and web search stay on your Claude account.

**Why a mod instead of `ANTHROPIC_BASE_URL`?** Pointing Claude Code at a local server that way swaps the API behind every request, so the features tied to your Claude account stop working: voice dictation, and web search. The trap is that web search stays enabled but silently returns nothing, which is easy to miss if you don't use it often. This mod only reroutes model requests: your login stays active, voice dictation keeps working, and web search requests are answered by a Claude model.

![switchyard-model-claude demo](assets/demo.gif)

Type `/endpoint` for the menu: add a server by URL, then pick a model to switch to it live. `/endpoint help` lists the text commands.

Local models show up in `/model` as "Local · server · model" rows. Claude Code only reads picker rows from settings, so the mod writes its own `local-*` rows to `~/.claude/settings.json` (nothing else is touched). Run `/endpoint set picker off` before uninstalling to remove them.

MIT
