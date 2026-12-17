| Item | Class | Case | Harm | State | Evidence |
|---|---|---|---|---|---|
| sheet | items | - | - | R1 O1 F1 E1 L1 X1 | main to HEAD |
| sheet | set | - | - | 393 pt, default, en | booted simulator; no other setting agreed |
| R1 | entries | - | - | 2 | Save button src/screens/QuickNote.tsx:66, Save tile src/screens/Home.tsx:40 |
| R1 | request-status 503 | C01 | High | selected J1 | src/api/quickNotes.ts:41 |
| R1 | request-network | C02 | High | selected J2 | src/api/quickNotes.ts:47 |
| R1 | request-slow | C03 | Medium | ranked-out | src/screens/QuickNote.tsx:80 |
| R1 | write-and-read-fail 503 | C04 | High | selected J1 | POST src/screens/QuickNote.tsx:95, GET src/screens/QuickNote.tsx:99 |
| R1 | write-and-read-fail network | C05 | High | selected J2 | POST src/screens/QuickNote.tsx:95, GET src/screens/QuickNote.tsx:99 |
| R1 | leave-during back | C06 | High | ranked-out | src/screens/QuickNote.tsx:30 |
| R1 | tap-again | C07 | High | selected J3 | src/screens/QuickNote.tsx:60 |
| R1 | tap-other clear | C08 | Medium | selected J3 | src/screens/QuickNote.tsx:120 |
| R1 | retry-after-failure | C09 | High | waiting: write authorization for a second save | src/screens/QuickNote.tsx:130 |
| R1 | reenter-after-failure | C10 | Medium | ranked-out | src/screens/QuickNote.tsx:22 |
| R1 | other-path-after-failure | C11 | High | selected J1 | Save tile src/screens/Home.tsx:40 |
| O1 | tap-during-opening clear | C12 | Medium | needs-burst-tap | src/screens/QuickNote.tsx:101 |
| F1 | state-cross-path | C13 | High | selected J2 | src/screens/QuickNote.tsx:18 |
| E1 | reads | - | - | - | pinned set: src/hooks/usePinned.ts:8-30, src/rules/pinned.ts:10-44 |
| E1 | rule-combinations | C14 | High | selected J2 | src/rules/order.ts:12-30 |
| E1 | rule-agreement | C15 | High | needs-fixture | src/rules/pinned.ts:31-36 |
| L1 | grid | - | - | 393 pt, 420 pt x default, XXXL, AX-M x en | app.json:14; src/i18n/index.ts:3 |
| L1 | layout-cell | C16 | Medium | waiting: input NOTE_TEXT | 393 pt, default, en |
| L1 | layout-cell | C17 | Medium | waiting: text size XXXL | 393 pt, XXXL, en |
| L1 | layout-cell | C18 | Medium | waiting: text size AX-M | 393 pt, AX-M, en |
| L1 | layout-cell | C19 | Medium | waiting: 420 pt device | 420 pt, default, en |
| L1 | layout-cell | C20 | Medium | waiting: 420 pt device, text size XXXL | 420 pt, XXXL, en |
| L1 | layout-cell | C21 | Medium | waiting: 420 pt device, text size AX-M | 420 pt, AX-M, en |
| X1 | happy-path | C22 | High | selected J3 | src/screens/QuickNote.tsx:60 |
| X1 | empty-draft | C23 | Low | ranked-out | src/screens/QuickNote.tsx:52 |
