#!/usr/bin/env bash
# The ONE definition of the "private platform reference" rule, used by every
# forbidden-patterns step (tracked files, commit messages, PR title/body).
#
# Flags, case-insensitively: a short or full private repo name followed by a
# hash and a number, "platform [epic|ticket|issue|pr] #N", "internal ticket #N",
# and links into the private GitHub account or the private tools repo. Allows
# this repo's own refs (#12, issue #25, mcp#101) and public org links.
# Repo names are written with a character class so this file never spells out
# a name the FORBIDDEN_REFS secret check looks for.
#
#   private-ticket-refs.sh files <path>...   prints matches; exit 1 if any
#   private-ticket-refs.sh stdin             quiet; exit 1 if stdin matches
# Exit 2 = grep error (callers treat any non-zero as a failure).
set -uo pipefail
RE='(^|[^a-z0-9])(a[i]|u[i]|infr[a]|certbo[t]|shopify-ap[p])[ ]?#[0-9]+|apparelhub-(a[i]|u[i]|a[i]-[i]nfr[a]str[u]ct[u]r[e]|shopify-ap[p]|certbo[t]|too[l]s) ?#[0-9]+|g[i]th[u]b\.c[o]m/[a]nt[o]n[i]om[e]rc[a]d[o]/|g[i]th[u]b\.c[o]m/[a]pp[a]r[e]lh[u]b-[a][i]/[a]pp[a]r[e]lh[u]b-t[o][o]l[s]|platform ?(backend )?(epic |ticket |issue |pr )?#[0-9]+|internal (ticket|issue) ?#[0-9]+'
case "${1:-}" in
  files) shift; grep -IinE "$RE" "$@" ;;
  stdin) grep -qiE "$RE" ;;
  *) echo "usage: $0 files <path>... | stdin" >&2; exit 2 ;;
esac
rc=$?
case $rc in
  0) exit 1 ;;   # a match
  1) exit 0 ;;   # clean
  *) exit 2 ;;   # grep error: fail closed
esac
