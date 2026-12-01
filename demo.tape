# VHS script for the README GIF: https://github.com/charmbracelet/vhs
# Run from the repo root:  vhs demo.tape
# Uses the bundled fake agent and a fake clock (see scripts/demo.sh), so the
# overnight wait plays out in about a second and no account is needed.

Output demo.gif
Set Shell "bash"
Set FontSize 15
Set Width 1200
Set Height 760
Set TypingSpeed 40ms

Type "bash scripts/demo.sh"
Sleep 500ms
Enter
Sleep 4s
