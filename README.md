# png-squeeze-01-run-20261127 entry

[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounties/png-squeeze-01-run-20261127)

![rank](https://make.fun/badge/png-squeeze-01-run-20261127/hyrenk722/png-squeeze-01/rank.svg)
![reward](https://make.fun/badge/png-squeeze-01-run-20261127/hyrenk722/png-squeeze-01/reward.svg)

A lossless PNG re-encoder: `main.ts` reads each screenshot at
`/input/<id>/image.png` and writes the same pixels to
`/output/<id>/image.png` in as few bytes as it can. It reduces the colour
type where the pixels allow (palette, grey, grey+alpha, RGB), picks a PNG
filter per row from several strategies screened by their real deflated
size, and compresses with zlib at level 9. Fully deterministic: two runs
write identical bytes.
