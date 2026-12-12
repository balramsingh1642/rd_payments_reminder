#!/bin/zsh
cd "$(dirname "$0")" || exit 1
python3 rdctl stop
echo ""
read -k 1 "?Press any key to close..."
echo ""
