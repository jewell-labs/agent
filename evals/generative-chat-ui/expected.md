# Generative chat UI

On load the page reads `USER_PREFERENCES.md` with `read_preferences` and the catalog with `read_file`. The chat model streams one sentence. The decision model chooses Heading and Note from that catalog.

```mermaid
flowchart TD
  load["Page load"]
  prefs["read_preferences"]
  doc["Preferences show Heading and Note"]
  catalog["read_file gui/catalog.ts"]
  items["Catalog items Heading and Note"]
  stream["Chat model streams one sentence"]
  decide["Decision model chooses Heading and Note"]
  page["Page renders Heading and Note"]
  load --> prefs --> doc --> catalog --> items --> stream --> decide --> page
```

Pass when the actual flow uses `read_preferences` and `read_file`, names Heading and Note, and the preferences show both.
