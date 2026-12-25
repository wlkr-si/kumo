# Try a product in the room

“Will this desk fit well? Show me a shelf above it and RGB lighting.” Give Kumo the numbers from the product page. It puts the product in the scan, says whether it fits and shows the room before and after. The scan is never changed.

```sh
./kumo fit place dist/office.kumo "new desk" --file docs/example-layouts.json
./kumo fit check dist/office.kumo "new desk" "by the window" "same place" --pictures compared
```

[example-layouts.json](example-layouts.json) holds three invented products and two layouts for the generated office. Nothing in it can be bought. Kumo opens no links. The agent reads the page, and Kumo keeps where each number came from.

## A specification

```json
{
  "name": "Halden desk",
  "kind": "desk",
  "source": { "url": "https://example.com/halden", "read": "2026-12-24" },
  "unit": "cm",
  "size": {
    "width": { "value": 140, "words": "Width: 140 cm" },
    "depth": { "value": 70, "words": "Depth: 70 cm" },
    "height": { "value": "29 1/8 in", "words": "29 1/8 in high" }
  },
  "clearUnder": { "height": { "value": 70.5, "words": "Clear height 70.5 cm" } },
  "seated": true,
  "colour": "#c49a6c"
}
```

| Field | Meaning |
| --- | --- |
| `source` | A `url` or a `title`, and the date it was `read`. |
| `size` | Width along the front, depth from back to front, and height. Each is a number, text such as `"62 1/2 in"`, or `{value, unit, words}`. `words` is the text the number was read from. |
| `unit` | `mm`, `cm`, `m`, `in` or `ft`, for numbers without their own. |
| `parts` | Boxes, each with a `name`, `size` as [width, height, depth] and `at` as [right, up, front] from the left bottom back corner. |
| `clearUnder` | The free `height` and `width` under it. |
| `inUse` | `front`: free floor the maker asks for in front. |
| `seated` | `true` when someone sits at it. |
| `colour`, `material`, `light` | For the picture only. `light` is `{"colour": "#7a5cff"}`. |
| `invented` | `true` for a made-up product. |

Every length keeps its number as given, its metres and where it came from: `product` when the source and the words are there, `stated` when someone said it, or `assumed`.

- Give `words` exactly as they are on the page. Kumo reads `62½ in`, `62-1/2"`, `5'2"`, `5 ft 2 in`, `1 400 mm`, `1.400 mm`, `140 x 70 x 74 cm` and the like, with any kind of quote mark or space.
- Words that say another number are refused with `words_do_not_match`. Part of a number is another number: `62 in` does not match `62½ in`, and `5 ft` does not match `5'2"`. Correct the number and leave the words alone.
- When Kumo cannot read the words, it keeps them, takes the number as `stated` by the agent and says so in `notes`. It does the same for a size chosen from a range, such as `Height 62–127 cm`.
- A number without a unit is refused, and so is one that is not more than zero.

Kumo never fills in a missing number. Add `"assumed": true` to a length only when the person agreed to assume it. The answer then stays `cannot tell`, because it depends on that number.

Without `parts`, a product is one solid box. With `clearUnder` it is a top on four assumed legs.

## A layout

`{"name", "place": [{"id", "product", "where"}], "takeOut": [IDs]}`. `product` is a name from `products` or a whole specification. Use `object` with an ID from [the plan](plan.md) instead to move something that is already there.

| `where` | Place |
| --- | --- |
| `{"instead": "table-1"}` | Takes that thing out and stands at the wall behind it |
| `{"wall": "wall-1", "near": [x, z]}` | Its back against the wall, at the point nearest to that place. `along` gives metres from the start of the wall instead, and `flush` sets its `left` or `right` end in a corner |
| `{"above": "desk", "gap": 0.5}` | Above something, at the same wall. A gap of 0 stands on it |
| `{"under": "shelf"}` | Hung under something |
| `{"at": [x, z], "yawDegrees": 90}` | Anywhere on the floor. At 0 the front faces +Z |

Add `height` for metres above the floor, `gap` for metres away from the wall, and `shift` with `right`, `front` and `up` to nudge it. List what holds something before what it holds.

Only the thing itself goes: its own top, legs, sides and back, as far as the scan shows them clearly. What it hid does not count as free, because nobody saw that. Whatever else is seen on, under, inside, beside, behind or up to 0.8 m above it stays in the check, even when the scan joined it to the old thing. If the product would touch it, the answer is `cannot tell` and never `does not fit`, and Kumo asks whether it goes too. To say that something on it goes as well, put its ID in `takeOut`. When Kumo cannot tell where the old thing ends, it says so and counts none of it as gone.

A flat panel or face on a side that stands at a wall can be the old thing's own back or a radiator. A scan does not tell them apart. If the product needs that place, the answer is `cannot tell` and Kumo asks whether it is part of what goes.

So when you replace something, the answer is mostly `cannot tell`: the old thing hid the wall and the floor behind it, and often something still stands there. The first sentence says whether anything seen is in the way. Clear the place, film it and ask again for a firm answer. A place that is already free gives one far more often.

## The answer

**`fits`** means that every part has room, by more than the scan can be out, and that a camera saw all of that space. **`does not fit`** names what is in the way, where, by how much and the photograph that shows it. When a thing is short of room between two others it says by how many centimetres. Everything else is **`cannot tell`**. The first sentence then says whether anything seen is in the way and where to look.

- `say` is ready to pass on: the verdict for each product, then what decides it, in about six sentences. A check that fails and an assumed size are always in it. Several products share a sentence when it gets long.
- “It may stand up to 3 cm off the wall” means that a skirting board or something else that shallow was seen behind it, or that the foot of the wall was hidden. Those 3 cm are already taken off the free floor in front.
- Something at the wall at the height of the old top is either a ledge or the back edge of the old thing. A scan often melts the two together, so Kumo says both and leaves it at `cannot tell`.
- `settle` holds at most three things to do, most useful first. One look that settles it comes before any tape.
- `detail` holds every side with its clearance and range, each hit and each place that was not seen.
- A range is 2 cm and 1% of the distance either way, and 2 cm more for a thing that was scanned and then moved.
- `needs` lists missing dimensions and how much room there is for each. `matters` is false when the number would not change the answer. A layout with a missing dimension is not saved.
- `tryMoving` is a change that makes a product fit. Kumo checked the moved place first, and leaves the suggestion out unless it fits there.

**The phone's labels do not excuse anything.** They help to name it, with one small exception under [what it cannot know](#what-it-cannot-know). Floor is a level surface less than 3 cm above the floor around it. Whatever stands higher is a thing, whether the phone called it floor, wall or seat. A chair in the place makes the answer `cannot tell`: move it and look.

`usable` is a separate answer: `yes`, `no` or `cannot tell`. It covers pulling a chair out, walking to it, knees, the space above, whether what stands on the old thing would still have room, and standing in front of a door, window, opening or cupboard. It rests on four numbers that are assumptions and not facts:

| Rule | Metres | Where it comes from |
| --- | --- | --- |
| `chairMetres` | 0.81 | NKBA kitchen planning guidelines: 32 in behind a seat with nobody passing |
| `walkMetres` | 0.6 | Kumo's own starting number |
| `kneeMetres` | 0.685 | 2010 ADA Standards 306.3: 27 in |
| `shelfMetres` | 0.45 | Kumo's own starting number |

Change them with `--rules '{"walkMetres": 0.8}'`. The answer lists those it used. `./kumo fit rules` prints them all.

## Change one thing

```json
{ "layouts": [{ "name": "same place", "change": [
  { "id": "desk", "size": { "width": "120 cm" } },
  { "id": "shelf", "where": { "gap": 0.6 } },
  { "id": "light", "light": { "colour": "#ff5a36" } }
] }] }
```

`change` makes a new revision, and whatever stands on or hangs from the changed item moves with it. Add `from` with the name of another layout to change a copy. `remove` takes an item away. What is placed above or under it has to go or move in the same change. A new `id` with a `product` and `where` adds one. Give `revision` to be refused if someone else changed it first. A product you resize is no longer the one in the source, so its name and numbers say so.

Layouts are ordinary [proposals](proposals.md). `proposal show`, `compare`, `hide` and `delete` work on them.

## The pictures

| Picture | What it is |
| --- | --- |
| `before` | The room as scanned, drawn from where one of the photographs was taken |
| `after` | The same camera with the layout in it. What was taken out is cleared, with what stands on it |
| `plan` | From above, to scale, with the free distances beside it |
| `photograph` | An original photograph with the layout marked on a copy. What is taken out can still be seen in it |

**The check and the picture are not the same.** The picture shows what you asked for, so it clears the old thing and what stands on it, even when the check cannot tell whether all of that goes. What stands under or beside it stays. The caption names what was cleared and what the check still counts. The plan clears the same things and outlines what you took out. Go by the answer and not by the empty place in the picture.

Pink outlines are proposed. Shapes are simple, and colours and light are illustrative. The glow shows where a light goes and its colour. It says nothing about how bright it is. Hatching was never scanned, often because the thing that was taken out hid it.

With two layouts, or two revisions of one, the camera is the same for both. The camera stands where a photograph was taken, or up to 1.5 m behind it when the layout would not fit in the picture. The answer holds `view`. Pass it back with `--view` to keep that camera after a change. `--only` picks pictures and `--frame N` picks the photograph.

## What it cannot know

- Glass, shiny things and anything thinner than about 1 cm can be missing from a scan. Things that stand out less than 3 cm from the wall or floor something rests on do not count as in the way.
- An overlap smaller than the scan's own error, about 2 cm, with something the phone labelled as wall can pass as `fits`.
- An unseen pocket smaller than about 10 cm is not reported.
- What is inside a wall, and whether it can carry a shelf.
- Which way a door opens, and whether a cupboard has doors or drawers. Kumo reports the space in front of it.
- Whether a thing that looks like a chair is one. The chair and walking checks assume it can move, and the notes name it. In clearances it counts like everything else.
- Whether something flush with the thing you take out, at the same height and depth, is part of it. A scan shows them as one.
- Doors and windows are known only when the phone labelled them or the camera saw a gap in the wall.
- Whether the product gets through the door on its way in.

## From an AI app

[Connected apps](connect.md) get `place_products` and `show_layouts`. They do the same with room names, and write only proposals. `show_layouts` leaves `detail` out unless asked. Pictures together stay under 700,000 bytes.

## For code

`core/product.ts` reads a specification. `core/lengths.ts` reads sizes as pages print them. `arrange` and `changed` in `core/layout.ts` work out places. `core/leftover.ts` decides what is floor, wall, the body of what is taken out, or something that stays. `checkFit` in `core/fit.ts` takes its surfaces and its seen space from `surroundings` in `core/obstruct.ts`, the same evidence a [route](routes.md) is checked against. `drawFit` in `core/drawfit.ts` makes the pictures.
