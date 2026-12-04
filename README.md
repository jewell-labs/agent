# agent

[Run the agent](https://jewell-labs.github.io/agent/)

A browser is enough. The models download into that browser and the chat runs there. On Linux, this repository is a Pi agent: one text box, MCP for files, git, skills, and local servers, and a commit when the work moves on.

## Project

You type in one text box. On Linux, Pi uses the tools in this repo and leaves the next agent a commit.

The public page is that text box for anyone. The first visit asks for one chat model and one decision model. Both download in the browser and stay in its cache. A short preference document in the browser tells the decision model which catalog items to show. The chat model speaks when the page loads.

## Use cases

- Chat from the public page. The models stay in the browser.
- Run Pi on Linux and change this repo from the text box. The handoff is a commit.
- Save UI preferences in the browser. The decision model uses them to lay out the page.

## Setup

Install Bun, Pi, and Portless. Pi reads `~/.pi/agent/auth.json` for DeepSeek. Trust this project when Pi asks.

```sh
git clone https://github.com/jewell-labs/agent.git
cd agent
bun install
portless doctor
pi --approve --model deepseek/deepseek-flash-fb
portless run --name agent -- bun run gui
```

Open the URL from `portless get agent`.

## Evals

<!-- evals:start -->
- [Add a status line to the tiny page](https://agent.localhost/evals/add-status-line-tiny-page)
- [Generative chat UI](https://agent.localhost/evals/generative-chat-ui)
<!-- evals:end -->

An eval is a graded flow. Open its link on your machine after the page is up. A separate Pi agent reads the expected diagram and the actual flow, then answers pass or fail. A pass stays in the list above.
