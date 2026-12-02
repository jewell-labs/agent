---
name: tiny
description: Use when changing the tiny page catalog, its heading, or its status tool.
---

# Tiny page

## Catalog

The page is a json-render catalog with a heading, a button, and a status line. The heading text is the Heading element's `text` prop.

## Behavior

The button uses the `button` behavior from `@ui-sdk/core/button` with type `button`. This server has no document, so the page renders one plain button element with that type. Do not add a second component library.

## Status

`app_status` is the mcp-handler tool on `POST /mcp`. It returns the status line.
