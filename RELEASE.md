# Release checklist

Everything below is ready but not done, because each step publishes something under the
maintainer's name.

1. **npm:** `npm login`, then `npm publish` (the name `quantray` was free on Dec 22 2026). After
   that, `npx quantray <target>` and `npx -p quantray ollama-safe pull <model>` work, and the
   README's `github:` commands can change to the short ones.
2. **Web page:** Settings > Pages > Source: GitHub Actions, then run the `pages` workflow. Add the
   page's address to the README.
3. **Announcement:** the 10-second demo is the web page with a Hugging Face link pasted and Agent
   mode flipped on a quarantined template. Only cite sources the README already cites.
