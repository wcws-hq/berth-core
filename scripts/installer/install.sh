#!/bin/sh
# shellcheck disable=SC2034 # the variables below are read by the bootstrap code render.sh pastes in
# Berth installer. Served at https://get.<your domain>/install
#
#   curl -fsSL https://get.example.com/install | sudo sh
#   curl -fsSL https://get.example.com/install | sudo sh -s -- --domain app.example.com --email me@example.com --yes --accept-license
#
# Read it before you run it: it only downloads the signed release.json, checks the Ed25519 signature with openssl
# against the public key written below, downloads the package that file names, checks its SHA-256, unpacks it into a
# temporary directory and starts the installer inside. Nothing else is fetched, and no other script is piped to a shell.
#
# This is a TEMPLATE. scripts/installer/render.sh (called by scripts/package.sh) writes the release URL, the public
# key and the shared bootstrap code into the copy you publish. Until a key is filled in this script refuses to run
# (BERTH_ALLOW_UNSIGNED=1 BERTH_BASE_URL=... overrides that for local tests only and turns the signature check off).
set -eu

PRODUCT="Berth"
KIND="control"
INSTALLER="install.sh"
BASE_URL="@BERTH_RELEASE_BASE_URL@"
GET_URL="@BERTH_GET_URL@"
PUBLIC_KEYS="@BERTH_PUBLIC_KEY@"

# @BOOTSTRAP_LIB@

b_main "$@"
