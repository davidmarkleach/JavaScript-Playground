#!/bin/bash
# GH4 right-click helper for macOS Finder Quick Actions.
#
#   gh4-macos.sh rotate <files...>   ask which way, write a lossless vertical copy
#   gh4-macos.sh look   <files...>   bake the Alexa look with ffmpeg
#
# The Quick Action passes the selected files as arguments. This script finds
# node/ffmpeg (Automator runs with a bare PATH), prompts for the rotation, runs
# gh4-cli.js, and shows a Finder notification. Set up steps are in
# gh4-right-click-macos.md.

# Homebrew (Apple Silicon + Intel) and nvm's default node, then the system PATH.
export PATH="/opt/homebrew/bin:/usr/local/bin:$HOME/.nvm/versions/node/current/bin:$PATH"

DIR="$(cd "$(dirname "$0")" && pwd)"
MODE="$1"; shift

notify() { osascript -e "display notification \"$1\" with title \"GH4 Studio\"" >/dev/null 2>&1; }

if ! command -v node >/dev/null 2>&1; then
	notify "Node.js not found — install it to use this action."
	exit 1
fi

for f in "$@"; do
	case "$MODE" in
		rotate)
			choice=$(osascript -e 'choose from list {"90 — grip was at the top", "270 — grip was at the bottom", "180 — upside down", "0 — back to landscape"} with title "GH4 Studio" with prompt "Which way was the camera turned?" default items {"90 — grip was at the top"}' 2>/dev/null)
			[ -z "$choice" ] || [ "$choice" = "false" ] && continue   # Cancel
			deg="${choice%% *}"
			if out=$(node "$DIR/gh4-cli.js" rotate "$f" "$deg" 2>/dev/null); then
				notify "Saved $(basename "$out")"
			else
				notify "Couldn't tag $(basename "$f")"
			fi
			;;
		look)
			if ! command -v ffmpeg >/dev/null 2>&1; then
				notify "ffmpeg not found — run: brew install ffmpeg"
				exit 1
			fi
			notify "Grading $(basename "$f")…"
			# Use a cube named like the clip if it sits next to it, else the default look.
			cube="${f%.*}.cube"
			args=(look "$f"); [ -f "$cube" ] && args+=(--cube "$cube")
			if out=$(node "$DIR/gh4-cli.js" "${args[@]}" 2>/dev/null); then
				notify "Saved $(basename "$out")"
			else
				notify "Couldn't grade $(basename "$f")"
			fi
			;;
		*)
			notify "Unknown action: $MODE"; exit 1 ;;
	esac
done
