---
name: servers
description: Use when starting, opening, or listing local apps and services.
---

# Servers

## See what is running

List running services with `servers_list`. Open one with `server_url`.

## Start one

Create one with `server_start` and a `package.json` script name. The script listens on `PORT` and `HOST`. Do not write a port number, a localhost address, or a 127.0.0.1 address. `server_stop` stops only a server this agent started. After it is running, open that https URL with the browser tools.
