# switchyard-model-claude

Install: `/plugin install switchyard-model-claude --marketplace ExtReMLapin/switchyard-model-claude`

**Switch Claude Code to a local LLM (llama.cpp, vLLM, any `/v1/messages` server) live, from `/model`.**

![demo](assets/demo.gif)

|                        | `ANTHROPIC_BASE_URL`   | **this mod** |
|------------------------|:----------------------:|:------------:|
| Voice dictation        | ❌                     | ✅           |
| Web search             | ⚠️ on, returns nothing | ✅           |
| Switch without restart | ❌                     | ✅           |
| Launch arguments       | needed                 | none         |
| Models in `/model`     | ❌                     | ✅           |

```
/endpoint                  menu: add a server by URL, pick a model
/endpoint use claude       back to Claude
/endpoint set picker off   run before uninstalling
```

MIT
