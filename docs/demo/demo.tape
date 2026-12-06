# README demo. Render from the repository root:  vhs docs/demo/demo.tape
# The slash commands run this same bridge. The fake agy replays a review that
# the real agy 1.5.25 produced, so recording spends no quota.
Output docs/demo/demo.gif

Set Shell "bash"
Set FontSize 15
Set Width 1120
Set Height 640
Set Padding 20
Set Theme "Catppuccin Mocha"
Set TypingSpeed 45ms
Set CursorBlink false

Hide
Type "source docs/demo/setup.sh && clear" Enter
Sleep 1s
Show

Type "git diff --stat" Sleep 400ms Enter
Sleep 1.5s
Type "antigravity review    # what /antigravity:review runs" Sleep 500ms Enter
Sleep 9s
