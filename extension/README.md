# BloomCode capture (Chrome extension)

After an accepted LeetCode submission, this extension asks how it went and saves your answer to BloomCode, which brings the problem back for review.

## Set up

1. Open `chrome://extensions`, turn on **Developer mode**, choose **Load unpacked** and pick this `extension` folder (from the project, or unzipped from the release page).
2. In BloomCode, open **Settings → Browser capture** and copy the capture token.
3. Click the extension's icon to open its options, paste the token and choose **Save and test**.

BloomCode must be open when you rate a submission. The port is 4317 unless you start BloomCode on another one.

## Use

Submit on LeetCode as usual. When an accepted result opens, a small card appears in the corner:

| Choice             | Recorded as                           | Comes back                               |
| ------------------ | ------------------------------------- | ---------------------------------------- |
| Struggled          | Solved with the solution or much help | Tomorrow                                 |
| OK                 | Solved with a hint                    | In 3 days                                |
| Easy, no review    | Solved alone                          | Never, unless a later attempt needs help |
| Easy, review again | Solved alone                          | One step further: 3, 7, then 14 days     |
| Skip               | Nothing                               |                                          |

Above those choices you can enter the time it took, set a confidence from 1 to 5 and write notes. All three are optional and are saved with the choice you click.

If LeetCode's stopwatch in the top bar is running, the time is filled in from it; check it before you click. The stopwatch has no stable name on the page, so it is found by its look, and LeetCode may change that. You can always type the time as minutes:seconds, and correct it later in BloomCode (question page → **Edit time**).

The more help you needed, the more reviews follow: a struggle is reviewed after 1, 3, 7 and 14 days, a hinted solve after 3, 7 and 14, and an easy one once after 14 days or not at all. A struggle at any point starts again at 1 day.

Each submission is asked about once, and only within 15 minutes of submitting, so browsing old submissions asks nothing.

## What it reads and sends

- From LeetCode, with your login: the submission's code, language, result and time, the problem's title, difficulty and topics, and the stopwatch reading shown in the top bar. It never submits or changes anything there.
- To BloomCode on `127.0.0.1` only: that submission with your rating, time, confidence and notes. The capture token can save a capture and nothing else.

It relies on LeetCode's own page API (`submissionDetails` and `question`), which is not a public contract. If LeetCode changes it, the card stops appearing until `content.js` is updated; the browser console then shows a `BloomCode capture:` warning.

A submission that was not accepted is not captured. To record a problem you gave up on, start it from BloomCode instead.
