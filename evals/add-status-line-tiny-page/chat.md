# Chat path

This is the browser chat turn. It is a reference. The graded flow is `expected.md`.

```mermaid
flowchart TD
  visit["First visit"]
  pick["Dialog: one chat model and one decision model"]
  save["Saved choice"]
  down["Two workers download in parallel"]
  cache["WebLLM cache"]
  ready{"Chat engine finished"}
  wait["Field stays disabled"]
  send["Person sends a message"]
  decide{"Decision engine finished"}
  hold["Message waits"]
  score["Decision model: choice and confidence"]
  speak["Chat model speaks that result"]

  visit --> pick --> save --> down --> cache --> ready
  ready -->|no| wait
  ready -->|yes| send --> decide
  decide -->|no| hold --> score
  decide -->|yes| score --> speak
```
