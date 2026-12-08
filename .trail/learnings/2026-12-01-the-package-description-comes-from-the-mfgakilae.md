---
title: The package description comes from the index annotations that CI writes after the push
author: MfgAkilae
date: 2026-12-01
branch: docs/install-guide
id: l-f21042af
scope: repo
status: active
src: agent
touches:
  - ".github/workflows/ci.yml"
  - README.md
  - infra/compose/README.md
---

## Decided
- The package page on GHCR shows a description only from the index annotations, because CI pushes an image index (the image plus a provenance attestation, "unknown/unknown"). CI rewrites the index after the push with `docker buildx imagetools create --annotation "index:org.opencontainers.image.description=…"` and pins the digest of that rewritten index in the installation archive.
- The final digest is the sha256 of `imagetools inspect --raw` of the tag; a `jq` guard checks that its manifests equal the pushed index and that the description is set, so a concurrent push to `:main` fails the step instead of pinning the wrong image.

## Tried and ruled out
- `docker build --annotation "index:…"`: the docker driver with the containerd image store drops index annotations without an error; the pushed index had none.
- Labels alone (`--label org.opencontainers.image.description`): GitHub reads labels only for single-platform images, so the page stayed empty.

## Watch out
- Each rewrite leaves the pushed index behind as one more untagged package version per main run.
- The description is plain text, at most 512 characters.

In the code: .github/workflows/ci.yml (env IMAGE_DESCRIPTION and IMAGE_LICENSES, steps "Build the application image" and "Publish the verified image on main").
