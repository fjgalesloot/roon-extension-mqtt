# roon-extension-mqtt
Roon Extension to integrate Roon into home automation systems by using the MQTT protocol

## Installation

clone the repository and change to extension directory

run
```
npm install
node .
```

To run as a systemd service, change the provided .service file as necessary and put the service configuration file in /etc/systemd/system.

You can set the hostname or IP address of the MQTT broker in the settings with the Roon application.

### Docker
You can also run this extension as a docker container. You'll have to use host networking for the extenstion to work properly with Roon.

Example commands:

for the master (stable) branch:

`docker run -v [volume or host-folder]:/usr/src/app/config/ --network host fjgalesloot/roon-extension-mqtt:latest`


or if you want to for the development (beta) branch: 

`docker run -v [volume or host-folder]:/usr/src/app/config/ --network host fjgalesloot/roon-extension-mqtt:beta`

The images are built for linux/amd64, linux/arm64 and linux/arm/v7 by GitHub Actions: `latest` from the master branch, `beta` from the development branch (see `Docker Build Commands.md`).



## Topics

The extension subscribes to all zone updates and pushes all info it gets from the Zone object found on https://roonlabs.github.io/node-roon-api-transport/Zone.html defined by the node-roon-api-transport service. It prepends the data with "roon/[zone-name]/...".

The MQTT topci for the 1 Line Now Playing information for a zone called Zone1 is: `roon/Zone1/now_playing/one_line/line1`.

As the characters +, / and #  are illegal MQTT topic characters, those will be replaced by -. So if the name of a zone is `Kitchen / Living Room` you should use the topic `Kitchen - Living-Room` when subscribing and/or publishing. The same logic applies to the `[output-name]` descibed below. 

The extension will ignore `+ 1` and similar when zones are grouped. So a grouped zone named `Kitchen + 2` will need to be addressed as `Kitchen` when you want to publish or subscribe to topics.

### Control

To control a zone or an output, push a MQTT message to a zone/output like the following examples:

Send 'play' command to zone: publish to `roon/[zone-name]/command` with message `play`

Send 'play' command to output: publish to `roon/[zone-name]/command/[output-name]` with message `play`

Available commands to use as message are defined by the RoonApiTransport: `play | pause | playpause | stop | previous | next`

### Settings

Settings apply to a zone, to change one push a MQTT message to a zone like the following examples:

Set 'shuffle' for a zone: publish to `roon/[zone-name]/settings/set/shuffle` with message `true` to activate and `false` to deactivate

Allowed messages for shuffle are: `true | false`

Set 'repeat' or 'loop' mode for a zone: publish to `roon/[zone-name]/settings/set/repeat` with message `all`

Allowed messages for repeat are: `disabled | one | all`

### Volume

To set the volume for a zone use the syntax:

Set volume to 65 for output: publish to `roon/[zone-name]/outputs/[output-name]/volume/set`  with message `65`
Mute or Unmute are also supported. Simpy publish the message `mute` or `unmute` to the same topic. When setting the volume the unmute command will also be sent to the output.

_Currently no check for valid volume levels is in place._

### Seek

To change the seek position of the currently playing media in a zone use the syntax:

Set seek position to 80 seconds for zone: publish to `roon/[zone-name]/seek/set`  with message `80`

_Currently no check for valid seek positions is in place._

### Power / Standby

So change the power mode of an output: publish to `roon/[zone-name]/outputs/[output-name]/power` with message `standby` to put the output into standby and `on` to power it on

Allowed messages for power are: `on | standby`

### Browsing

See for possible hierarchies: https://roonlabs.github.io/node-roon-api/RoonApiBrowse.html#~loadresultcallback

To play a specific browse item you can publish the Title of the item to play to a hierarchy topic or publish a JSON object if more control is desired.

Examples (message is case insensitive):

- publish to `roon/[zone-name]/browse/internet_radio` the message containing `radio title` starts playing the internet radion station
- publish to `roon/[zone-name]/browse/playlists` the message containing `playlist title` starts the play list (Play Now)
- publish to `roon/[zone-name]/browse/playlists` the message containing `{"title":"playlist title", "action":"Shuffle"}` starts the playlist shuffled
- publish to `roon/[zone-name]/browse/artists` the message containing `{"title":"artist name", "action":"Start Radio"}` starts Artist Radio
- publish to `roon/[zone-name]/browse/artists` the message containing `{"title":"artist name", "album":"album title", "action":"Shuffled"}` starts the album shuffled
- publish to `roon/[zone-name]/browse/artists` the message containing `{"title":"artist name", "album":"album title", "action":"Queue"}` queues the album
- publish to `roon/[zone-name]/browse/albums` the message containing `album title` starts the first album with the album title (Play Now)

### Grouping outputs

- publish to `roon/[zone-name]/outputs/add` the message containing the output name to group that output with the zone
- publish to `roon/[zone-name]/outputs/remove` the message containing the output name to remove that output from its group

## Sleep timer (EXPERIMENTAL)

Since version 2.4.0 the extension can control Roon's own, built-in sleep timer per zone (the moon icon in the Roon apps), and publishes its state.

**The official Roon API has no sleep timer.** This feature therefore uses Roon's *private* protocol (the one Roon's own apps use, TCP port 9332 on the Core). That protocol is unofficial and undocumented, and it may change or stop working with any Roon update. When that happens, only the sleep timer stops working: the rest of the extension keeps running, and the failure is shown in the extension status in Roon and on MQTT.

The feature is **off by default**. Turn it on in the extension settings in Roon: *Experimental: Roon sleep timer (private protocol)*.

Optional settings:

- *Server broker id override*: 32 hexadecimal characters. Only needed when the connection is refused with the ids derived from the Core id.
- *Core host/IP override*: normally the address of the Core found by the official API is used.

What the extension does, to stay gentle on the Core:

- it keeps one connection open (no connection per command, and no polling); the state is read from the zone updates the Core pushes;
- the only calls it makes are reading the Core's root service (which makes the Core send its zones) and `Zone::SetSleepTimer`, plus the protocol's keepalive every 10 seconds;
- it reconnects with a growing wait (30 seconds up to 5 minutes), renews the connection every night at 04:00, and stops trying after three refused handshakes in a row (save the extension settings to try again).

### Topics

Set the timer: publish to `roon/[zone-name]/sleep_timer/set` with message

- whole minutes, `1` to `720` (for example `30`), to start the timer;
- `off` or `0` to cancel it.

The Roon apps offer 15, 30, 45, 60 and 120 minutes.

State, per zone (retained when *Retain messages* is enabled):

| Topic | Payload |
| --- | --- |
| `roon/[zone-name]/sleep_timer/enabled` | `true` or `false` |
| `roon/[zone-name]/sleep_timer/minutes` | the duration last chosen, in minutes. Roon keeps this value after the timer is cancelled. Empty when Roon has none. |
| `roon/[zone-name]/sleep_timer/expires` | when the timer ends, ISO 8601 in UTC (for example `2026-12-02T22:15:00.000Z`); empty when the timer is off |

The remaining time is not published; compute it from `expires`.

Availability (always retained):

| Topic | Payload |
| --- | --- |
| `roon/sleep_timer/available` | `true` when the private connection is up, otherwise `false` (also when the feature is disabled) |
| `roon/sleep_timer/status` | a short text with the reason, for example `disabled in the extension settings` or the connection error |

`roon/online` still says whether the extension itself is running.

### Credits

The private-protocol client in `lib/roon-direct` is copied and adapted from [Rouen](https://github.com/meltface-80/Rouen) (MIT, Lewis Menzies), which ported it from [arthursoares/roon-api-reverse-engineering](https://github.com/arthursoares/roon-api-reverse-engineering) (MIT, Arthur Soares). See `lib/roon-direct/LICENSE`.

## Development

Run the tests with `npm test`. The sleep timer tests run against a simulated Core: they check the extension's side of the protocol and its error handling, not the behaviour of a real Roon Core.

Note: the Roon API packages are installed from the master branches of the `roonlabs` GitHub repositories (they are not published to npm).
