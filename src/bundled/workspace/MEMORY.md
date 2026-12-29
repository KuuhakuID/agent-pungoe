This project uses Agent Pungoe by KuuhakuID (`id.kuuhakuid.pungoe`), forked from Acode AI Agent (`acode.ai.agent`, MIT).
Hermes records environment facts and long-term decisions here (2,200 characters, § separator). Changes take effect in the next session. Each session freezes the prompt prefix to preserve the KV cache.
§
The target runtime is Android WebView (Acode). All code must work in the browser and the bundle must have zero Node dependencies.
