# Face test images

None of these people exist. The four portraits are StyleGAN-generated faces from Wikimedia Commons, released into the
public domain:

| File | Source |
|---|---|
| person-a.jpg | [File:Man 2.jpg](https://commons.wikimedia.org/wiki/File:Man_2.jpg) |
| person-b.jpg | [File:Woman 1.jpg](https://commons.wikimedia.org/wiki/File:Woman_1.jpg) |
| person-c.jpg | [File:This Person Does Not Exist example.jpg](https://commons.wikimedia.org/wiki/File:This_Person_Does_Not_Exist_example.jpg) |
| person-d.jpg | [File:Boy 1.jpg](https://commons.wikimedia.org/wiki/File:Boy_1.jpg) |

The others are made from them: resized to 512 px, darker or brighter (`-dim`, `-bright`), smaller in the frame
(`-medium`, `-far`), blurred, too dark, two faces side by side, and a picture with no face.

Head turns are imitated in the tests by squeezing one side of a frontal face. That is close enough for the face mesh
to measure a turn, but it is not a real head turn: real turns, blinks, glasses, beards and lighting must be checked on
a phone (see progress.md, manual checklist).
