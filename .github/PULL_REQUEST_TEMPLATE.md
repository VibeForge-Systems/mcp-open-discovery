## Summary

Describe what this PR changes and why.

## Related issue

Closes #

## Checks

- [ ] `.vibeforge/gate.sh` passed at commit and push
- [ ] Added/updated tests for behavior changes (a security-relevant change includes a regression test that fails with the fix reverted)
- [ ] Updated the docs and the `[Unreleased]` section of `CHANGELOG.md` for any change a user or operator would notice
- [ ] Every commit is signed off under the Developer Certificate of Origin (`git commit -s`)
- [ ] This change does not introduce new committed secrets or weaken auth/plugin-integrity

These boxes are self-reported. Once armed (`npm run hooks:install`), the git hooks run `.vibeforge/gate.sh` at commit and push, and the `CI` workflow runs it again on this pull request when GitHub Actions is enabled for the repository. The [NOT COVERED block](https://github.com/VibeForge-Systems/mcp-open-discovery/blob/main/.vibeforge/gates.yaml) at the top of `.vibeforge/gates.yaml` lists what the bar does not check. [CONTRIBUTING.md](https://github.com/VibeForge-Systems/mcp-open-discovery/blob/main/CONTRIBUTING.md#the-merge-bar) describes it.
