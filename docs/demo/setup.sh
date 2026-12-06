# Sourced (hidden) by demo.tape. Builds a throwaway repo with a 3-line diff and
# points the bridge at the fake agy, which replays a review recorded from the
# real agy 1.5.25 (tests/fixtures/print/review-json-schema). No quota is spent.
# Everything is copied to /tmp/agy-demo so no local path shows in the recording.
DEMO=/tmp/agy-demo
rm -rf "$DEMO" && mkdir -p "$DEMO/repo" "$DEMO/tests/fixtures"
cp -R plugins/antigravity "$DEMO/plugin"
cp tests/fake-agy.mjs "$DEMO/tests/" && cp -R tests/fixtures/print "$DEMO/tests/fixtures/"
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_NOSYSTEM=1
git -C "$DEMO/repo" init -q -b main
printf 'def add(a, b):\n    return a + b\n' > "$DEMO/repo/calc.py"
git -C "$DEMO/repo" add -A
git -C "$DEMO/repo" -c user.name=demo -c user.email=demo@example.com commit -qm init
printf '\ndef div(a, b):\n    return a / b\n' >> "$DEMO/repo/calc.py"
export ANTIGRAVITY_AGY_BIN="$DEMO/tests/fake-agy.mjs"
export ANTIGRAVITY_BRIDGE_STATE="$DEMO/state" ANTIGRAVITY_AGY_SETTINGS_DIR="$DEMO/agy"
export FAKE_AGY_SCENARIO=review-json-schema FAKE_AGY_INIT_DELAY_MS=2500
antigravity() { node "$DEMO/plugin/scripts/antigravity-bridge.mjs" "$@"; }
cd "$DEMO/repo"
export PS1='\[\e[1;35m\]~/my-project\[\e[0m\] $ '
