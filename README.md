# agent

## Setup

```sh
git clone https://github.com/jewell-labs/agent.git
cd agent
bun install
portless doctor
```

Pi reads `~/.pi/agent/auth.json` for DeepSeek. Trust this project once:

```sh
pi --approve --model deepseek/deepseek-flash
```

## Chat

```sh
portless run --name agent -- bun run gui
```

Open the URL from `portless get agent`.

## Evals

<!-- evals:start -->
- [Add a status line to the tiny page](https://agent.localhost/evals/add-status-line-tiny-page)
<!-- evals:end -->
