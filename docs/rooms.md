# Rooms

A scan that lands in your Downloads folder, by AirDrop for example, is a room. There is nothing to import. Ask for it by name.

```sh
./kumo rooms
./kumo rooms rename "Scan 2026-12-22 08.27" "My office"
./kumo size "my office" --a 11,35,42 --b 11,85,56 --a 4,22,59 --b 4,93,57 --along level
```

Every command that reads a scan takes a path, a name, part of a name or an ID. A path to a file that exists always wins, and anything written like a path (with a slash, a leading `.` or `~`, or an extension such as `.kumo`) is only ever treated as one.

## Names

- A file you named yourself keeps that name. The iPhone app's own file names become `Scan 2026-12-22 08.27`, in this Mac's time.
- A file name that would read as a path or an option is tidied: a leading `.`, `~` or `-` and extra extensions are dropped and it is cut at 80 characters. If nothing usable is left, the room gets the date instead.
- Capitals, extra spaces and accents do not matter, and part of a name is enough when only one room has it. When several do, Kumo lists them and you pick one by its whole name or ID.
- The ID comes from the recording, so it stays when you move or rename the file. Copies of one scan are one room.
- Renaming a room changes only Kumo's note of the name. The file is never renamed, moved, edited or uploaded.

## Where Kumo looks

It looks each time you ask, in `~/Downloads` and the folders one level inside it. Nothing runs in the background.

An ordinary video (`.mp4`, `.mov` or `.m4v`) is a room only in a folder you add yourself. Videos in `~/Downloads` are never listed or offered to an AI app. A video has `source: video` and no scale, so it has pictures but no plan, 3D view or sizes.

```sh
./kumo rooms folder add ~/Documents/Scans
./kumo rooms folder remove ~/Downloads
```

## When something is off

| You see | What it means |
| --- | --- |
| `status: partial` | The recording ends early. It may still be copying. What arrived can be read. |
| An entry under `skipped` | A damaged, empty or unreadable file, or a continuous recording. The message says which. |
| A folder marked `unreadable` | macOS has not let your terminal into it. Allow it under System Settings, Privacy and Security, Files and Folders. |
| `room_file_missing` | You renamed this room and its file has since left the watched folders. The name stays with it, so a new file of that name is listed with its ID added. |
| `settings_busy` | Another Kumo command is still saving. Nothing changed. Try again. |
| `name_taken` | Another room has that name, perhaps one whose file is gone. Rename that one first. |
| `settings_invalid` | The settings file is damaged. Kumo leaves it alone. Paths still work. |

Names and folders are kept in `~/Library/Application Support/Kumo/settings.json`. Set `KUMO_HOME` to keep them elsewhere, or `KUMO_FOLDERS` (colon separated) to look in other folders for one run.
