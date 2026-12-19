# Releasing

1. Make sure that `main` is clean and that CI passes.
2. Move the `Unreleased` entries in `CHANGELOG.md` to a new version section.
3. Set the same version in `package.json`.
4. Run `pnpm run check` and `pnpm run pack:check`. Make sure that the package contains only `dist/`, `README.md`, `LICENSE`, and `package.json`.
5. Commit the release, then tag it as `v<version>`.
6. Run `pnpm publish`. The `prepublishOnly` script runs `pnpm run check`, and `prepack` builds `dist/`.
7. Push the commit and the tag.
