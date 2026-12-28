#!/bin/sh
# shellcheck disable=SC2034 # the variables below are read by the bootstrap code render.sh pastes in
# Berth node installer. Served at https://get.<your domain>/agent
#
#   curl -fsSL https://get.example.com/agent | sudo sh
#   curl -fsSL https://get.example.com/agent | sudo sh -s -- --runtime docker --yes --accept-license
#
# Run it on each server you want to add. It asks for the join token from the control plane (Servers, Add server)
# with hidden input, or reads BERTH_JOIN_TOKEN from the environment (sudo BERTH_JOIN_TOKEN=... sh).
#
# Read it before you run it: it only downloads the signed release.json, checks the Ed25519 signature with openssl
# against the public key written below, downloads the agent package that file names, checks its SHA-256, unpacks it
# into a temporary directory and starts the installer inside. No other script is piped to a shell.
#
# This is a TEMPLATE. scripts/installer/render.sh (called by scripts/package.sh and scripts/package-agent.sh) writes the
# release URL, the public key and the shared bootstrap code into the copy you publish. Until a key is filled in this
# script refuses to run (BERTH_ALLOW_UNSIGNED=1 BERTH_BASE_URL=... overrides that for local tests only).
set -eu

PRODUCT="Berth"
KIND="agent"
INSTALLER="install-agent.sh"
BASE_URL="@BERTH_RELEASE_BASE_URL@"
GET_URL="@BERTH_GET_URL@"
PUBLIC_KEYS="@BERTH_PUBLIC_KEY@"

# @BOOTSTRAP_LIB@

b_main "$@"
