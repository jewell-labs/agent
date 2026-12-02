# agent

## Setup

```sh
git clone https://github.com/jewell-labs/agent.git
cd agent
bun install
```

Pi reads `~/.pi/agent/auth.json` for DeepSeek. Trust this project once:

```sh
pi --approve --model deepseek/deepseek-flash
```

## Chat

```sh
bun run gui
```

Open http://127.0.0.1:4173 and send a message.
