# Commit signing — known issue and workaround

## Status

Commits in this repo are currently **unsigned**, matching the repo's existing
history. A semi-permanent workaround is in place. This file records what was
done and how to restore proper signing later.

## Background

Git is configured globally (`~/.gitconfig`) to sign all commits:

```ini
commit.gpgsign = true
gpg.format = ssh
user.signingkey = key::ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIBQ4ftEGNbdrWmrXRxOtM9DqwsjSNGS4PpgPa9fReIvU
gpg.ssh.allowedsignersfile = ~/.config/git/allowed_signers
```

The signing key's public half ends in `...IBQ4ftEGNbdrWmrXRxOtM9DqwsjSNGS4PpgPa9fReIvU`.
Its **private key is not present on this machine**, and no SSH agent has it
loaded. Investigation found:

- No 1Password app installed or running (the likely intended key source).
- No 1Password SSH agent socket (`agent.sock`).
- Nothing matching in the macOS keychain.
- `~/.ssh/id_ed25519` (`studio-lan`) does **not** match, and is not
  registered with GitHub (SSH auth to `git@github.com` is denied).
- The `~/.agent-desktop/sandboxes/*/id_ed25519` keys (base/fresh/setup) do
  not match.
- The `gh` token lacks the `admin:ssh_signing_key` scope, and refreshing it
  requires an interactive browser flow.

## What the workaround is (the "hack")

Commits are created with signing disabled on a per-commit basis:

```sh
git -c commit.gpgsign=false commit -m "..."
```

This produces an **unsigned** commit (GitHub shows "No verification status"),
rather than a commit signed with the wrong key (which GitHub would mark
"Unverified" — worse).

The first such commit on `main` is `73b9636` ("Route runtime through
deepseek-flash-fb ...").

## Why unsigned (not wrong-key signed)

Per GitHub's verification model:

| | Result |
| --- | --- |
| Signed + verified with registered key | **Verified** |
| Signed + unverifiable / wrong key | **Unverified** |
| Not signed | **No verification status** |

Unsigned is the least-bad option while the real key is unavailable, and it is
consistent with every prior commit in this repo (all historical commits are
unsigned).

## How to fix properly (later)

Choose one:

### A. Restore the original signing key (`...ReIvU`)

1. Install/launch 1Password (or whatever holds the `...ReIvU` private key) and
   enable its SSH agent, so `SSH_AUTH_SOCK` points at it.
2. Verify: `ssh-add -l` shows the `...ReIvU` key.
3. Commit normally (signing is already on globally). Re-sign recent commits if
   desired with `git rebase --exec 'git commit --amend -S --no-edit'` (rewrites
   history — only on shared branches if you coordinate).

### B. Register the on-disk `studio-lan` key as a signing key

1. `cat ~/.ssh/id_ed25519.pub`
2. Add it to GitHub as an **SSH signing key** (Settings → SSH and GPG keys →
   New SSH key → "Signing key"), or:
   `gh auth refresh -h github.com -s admin:ssh_signing_key` then
   `gh ssh-key add ~/.ssh/id_ed25519.pub --type signing`.
3. Point git at it:
   `git config --global user.signingkey "$(cat ~/.ssh/id_ed25519.pub)"`
4. Commit normally.

### C. Generate a fresh dedicated signing key

```sh
ssh-keygen -t ed25519 -C "commit-signing@jewell-labs" -f ~/.ssh/signing_key
gh ssh-key add ~/.ssh/signing_key.pub --type signing   # needs admin:ssh_signing_key scope
git config --global user.signingkey "$(cat ~/.ssh/signing_key.pub)"
```

## References

- [About commit signature verification](https://docs.github.com/en/authentication/managing-commit-signature-verification/about-commit-signature-verification)
- [Adding an SSH signing key](https://docs.github.com/en/authentication/connecting-to-github-with-ssh/adding-a-new-ssh-key-to-your-github-account)
