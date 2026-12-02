# Add a status line to the tiny page

The tiny page catalog is Heading, Button, and Status. An agent reads that catalog with `read_skill` and reads the page spec with `read_file`.

```mermaid
flowchart TD
  task["Task: add a status line to the tiny page"]
  skill["read_skill tiny"]
  spec["read_file templates/tiny/spec.json"]
  items["Catalog items Heading, Button, Status"]
  line["Status text is present"]
  task --> skill --> spec --> items --> line
```

Pass when the actual flow uses those two tools, names Heading, Button, and Status, and a status line is present.
