# Security policy

Report vulnerabilities privately using **Report a vulnerability** on [Agent Pungoe's GitHub Security Advisories page](https://github.com/KuuhakuID/agent-pungoe/security/advisories/new). If private reporting is unavailable, ask for a private contact in an issue and keep vulnerability details out of that issue.

Include the affected Agent Pungoe and Acode versions, environment, impact, and sanitized reproduction steps. Never commit or attach API keys, tokens, pairing codes, private seeds, or session exports. Test on devices and workspaces you own or have permission to use.

Authorized ADB or Shizuku access on stock non-root Android runs as `uid=2000(shell)` within Android's permissions. Alpine PRoot's `uid=0` applies inside its user space. Android app-private data and system modifications remain subject to the device's access controls.
