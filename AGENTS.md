# ATEVA Agent repository instructions

When a task asks to package, release, publish, update, or distribute ATEVA Agent:

1. Read `docs/manual-release-runbook.md` completely before taking release actions.
2. Read `docs/portable-distribution.md` for the ZIP layout, employee prerequisites, installation, and updater behavior.
3. Use the manual Windows and internal GitLab workflow in the runbook. Do not create or enable GitLab CI or a GitLab Runner unless the user explicitly changes the release strategy.
4. Treat Git tags, Generic Package versions, and Releases as immutable. Never overwrite an existing release version.
5. Never print, commit, package, or persist a GitLab token beyond the temporary environment-variable flow documented in the runbook.
