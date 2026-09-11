## Summary

Describe what this PR changes and why.

## Related issue

Closes #

## Testing

- [ ] `npm run build` passes (typed runtime + plugins)
- [ ] `npm test` passes (smoke + policy)
- [ ] `npm run lint` passes
- [ ] Added/updated tests for behavior changes (security-relevant changes include a regression test)

## Notes

- [ ] This change does not introduce new committed secrets or weaken auth/plugin-integrity.
- Strict typecheck (`npm run typecheck:strict`) is blocking at the push stage — a strict error refuses the push, so there is no pre-existing backlog to excuse one.
- These boxes are self-reported. `.vibeforge/gate.sh` is the only thing that actually checks this code; see the NOT COVERED block at the top of `.vibeforge/gates.yaml`.
