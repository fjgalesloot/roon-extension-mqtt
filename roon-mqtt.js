const package_json = require('./package.json');
const mqtt = require('mqtt');
const fs = require('fs');
const roonSleepTimer = require('./roon-sleeptimer.js');
var mqttClient, roonCore, roonZones = {};
var debug = false;
var trace = false;
var mqttData = {};

var RoonApi = require("node-roon-api"),
	RoonApiStatus = require("node-roon-api-status"),
	RoonApiTransport = require("node-roon-api-transport"),
	RoonApiSettings = require('node-roon-api-settings'),
	RoonApiBrowse = require('node-roon-api-browse');


function mqttPublishJson(mqttBase, mqttClient, jsonData, retainFlag) {
	if (mqttClient && mqttClient.connected) {
		for (var attribute in jsonData) {
			var attributeTopic = toMqttTopic(attribute);
			if (typeof jsonData[attribute] === 'object') {
				mqttPublishJson(mqttBase + '/' + attributeTopic, mqttClient, jsonData[attribute], retainFlag);
			} else if (typeof mqttData[mqttBase + '/' + attributeTopic] === 'undefined' || mqttData[mqttBase + '/' + attributeTopic] != jsonData[attribute].toString()) {
				if (trace) { console.log('*** sending MQTT: ' + mqttBase + '/' + attribute + '=' + jsonData[attribute]); }
				mqttData[mqttBase + '/' + attributeTopic] = jsonData[attribute].toString();
				mqttClient.publish(mqttBase + '/' + attributeTopic, jsonData[attribute].toString(), { 'retain': retainFlag });
			} else {
				if (trace) { console.log('*** mqtt_publish_JSON nothing to publish to %s', mqttBase); }
			}
		}
	} else {
		if (debug) { console.log('*** mqtt_publish_JSON called but unable to publish. mqtt_client=%s', mqttClient ? (mqttClient.connected ? 'connected' : 'not connected') : 'undefined'); }
	}
}

function mqttGetClient() {
	try {
		if (mqttClient) { mqttClient.end(); }
		var protocol = "mqtt://";
		if (mySettings.mqttprotocol) { protocol = mySettings.mqttprotocol; }
		options = {};
		options.clean = true;
		options.clientId = "roon-extension-mqtt-" + (Math.random().toString(36).replace(/[^a-z]+/g, '').substr(0, 5)); //+= "." + hostname;
		options.servername = mySettings.mqttbroker;
		options.port = mySettings.mqttport;
		options.will = { topic: mySettings.mqttroot + '/online', payload: 'false', retain: true };
		if (mySettings.mqttusername && mySettings.mqttpassword) {
			options.username = mySettings.mqttusername;
			options.password = mySettings.mqttpassword;
		}
		if (typeof mySettings.tls_rejectUnauthorized !== 'undefined') {
			options.rejectUnauthorized = mySettings.tls_rejectUnauthorized;
		}
		if (mySettings.tls_cafile) {
			try {
				options.ca = fs.readFileSync('config/' + mySettings.tls_cafile);
			} catch (err) {
				setMqttStatus("Unable to open CA File (" + err + ")", true);
				return null;
			}
		}

		if (debug) { console.log('*** trying mqtt connect to %s with options=%s', protocol + mySettings.mqttbroker, JSON.stringify(options)); }
		mqttClient = mqtt.connect(protocol + mySettings.mqttbroker, options);

		mqttClient.on('error', function (err) {
			setMqttStatus("MQTT Broker Offline (" + err + ")", true);
		});

		mqttClient.on('connect', () => {
			mqttClient.publish(mySettings.mqttroot + '/online', 'true', { retain: true });
			mqttClient.subscribe(mySettings.mqttroot + '/+/command');
			//mqtt_client.subscribe(mysettings.mqttroot + '/browse');
			mqttClient.subscribe(mySettings.mqttroot + '/+/browse/+');
			mqttClient.subscribe(mySettings.mqttroot + '/+/outputs/+/volume/set');
			mqttClient.subscribe(mySettings.mqttroot + "/+/settings/set/+");
			mqttClient.subscribe(mySettings.mqttroot + "/+/outputs/+/power");
			mqttClient.subscribe(mySettings.mqttroot + '/+/outputs/add');
			mqttClient.subscribe(mySettings.mqttroot + '/+/outputs/remove');
			mqttClient.subscribe(mySettings.mqttroot + "/+/seek/set");
			mqttClient.subscribe(mySettings.mqttroot + "/+/sleep_timer/set");
			setMqttStatus("MQTT Broker Connected", false);
			sleepTimerRepublishAll();
		});

		mqttClient.on('offline', () => {
			setMqttStatus("MQTT Broker Offline", true);
		});

		mqttClient.on('message', function (topic, message) {
			if (debug) { console.log('received mqtt packet: topic=%s, message=%s', topic, message); }
			let topicSplit = topic.split("/");
			if (typeof roonCore !== 'undefined' && topicSplit[0] === mySettings.mqttroot) {
				if (debug) { console.log('*** we know of zones: %s', Object.keys(roonZones)); }
				let roonZone = roonZoneFindByMqttTopic(topicSplit[1]);
				if (roonZone == null) {
					console.log('*** zone %s not found!', topicSplit[1]);
				} else {
					let zoneName = roonZone["display_name"];
					if (topicSplit[2] === 'command' && topicSplit.length == 3) {
						// Control entire zone
						controlZone(roonZone["zone_id"], message);
					} else if (topicSplit[2] === "settings" && topicSplit[3] === "set" && topicSplit.length == 5) {
						// Change a zone's settings
						let setting = topicSplit[4];
						if (debug) { console.log("*** change settings %s to zone with id=%s", setting, roonZone["zone_id"]); }
						changeZoneSettings(roonZone, setting, message);
					} else if (topicSplit[2] === 'command' && topicSplit.length == 4) {
						// Control single output in zone
						let output = roonZoneFindOutputByName(zoneName, topicSplit[3]);
						if (output == null) {
							console.log('*** output %s not found in zone %s!', topicSplit[3], zoneName);
						} else {
							controlOutput(output["output_id"], message, zoneName);
						}
					} else if (topicSplit[2] === 'outputs' && topicSplit[4] === 'volume' && topicSplit[5] === 'set') {
						// adjust volume of an output
						if (debug) { console.log('*** find output id for zone=%s, output=%s', zoneName, topicSplit[3]); }
						let output = roonZoneFindOutputByName(zoneName, topicSplit[3]);
						if (output == null) {
							console.log('*** output %s not found in zone %s!', topicSplit[3], zoneName);
						} else if (typeof message === 'undefined' || message == '') {
							console.log('*** no message for volume set command!');
						} else {
							adjustOutputVolume(output["output_id"], message);
						}
					} else if (topicSplit[2] === 'outputs' && topicSplit.length == 4) {
						if (debug) { console.log('*** %s output %s to zone=%s', topicSplit[3], message, zoneName); }
						let output = roonOutputFindByName(message);
						if (output != null) {
							if (topicSplit[3] === 'add') {
								addOutputToZone(roonZone, output["output_id"], message);
							} else if (topicSplit[3] === 'remove') {
								removeOutputFromZone(roonZone, output["output_id"], message);
							}
						} else if (debug) {
							console.log('*** output %s not found', message);
						}
					} else if (topicSplit[2] === "outputs" && topicSplit[4] === "power") {
						if (debug) { console.log("*** find output id for zone=%s, output=%s", zoneName, topicSplit[3]); }
						let output = roonZoneFindOutputByName(zoneName, topicSplit[3]);
						if (output == null) {
							console.log("*** output %s not found in zone %s!", topicSplit[3], zoneName);
						} else if (typeof message === "undefined" || message == "") {
							console.log("*** no message for power command!");
						} else {
							changeOutputPower(output["output_id"], message);
						}
					} else if (topicSplit[2] === "seek" && topicSplit[3] === "set" && topicSplit.length == 4) {
						// Change seek position for a zone
						if (debug) { console.log("*** go to position %s in zone with id=%s", message, roonZone["zone_id"]); }
						if (!isNaN(message)) {
							roonCore.services.RoonApiTransport.seek(roonZone["zone_id"], "absolute", parseInt(message.toString()));
						}
					} else if (topicSplit[2] === 'sleep_timer' && topicSplit[3] === 'set' && topicSplit.length == 4) {
						// Experimental: Roon's own sleep timer, through the private protocol
						setZoneSleepTimer(roonZone, message);
					} else if (topicSplit[2] === 'browse' && topicSplit.length == 4) {
						let zoneId = roonZone["zone_id"];
						let hierarchy = topicSplit[3].toString().toLowerCase();
						let action = {};
						try {
							action = JSON.parse(message.toString().toLowerCase());
						} catch (e) {
							console.log('*** no valid JSON in message. Assume only title is passed. message: %s', message.toString());
							action.title = message.toString().toLowerCase();
						}
						if (action.title) { browseItem(zoneId, hierarchy, action); }
					} else {
						if (debug) { console.log('*** unkown topic=% message=%s', topic, message,); }
					}
				}
			}
		});
	} catch (err) {
		if (debug) { console.log('*** Error connecting: %s', err); }
		setMqttStatus("MQTT Broker Offline (error)", true);
	}
}

// ---------------------------------------------------------------------------
// Extension status line: the MQTT state, plus the sleep timer's when enabled
// ---------------------------------------------------------------------------
var mqttStatus = { text: "Starting", error: false };

function setMqttStatus(text, isError) {
	mqttStatus = { text: text, error: isError };
	updateStatus();
}

function updateStatus() {
	if (typeof roonSvcStatus === 'undefined') { return; }
	let text = mqttStatus.text;
	if (mySettings && mySettings.sleeptimer) {
		text += " | Sleep timer (experimental): " + (sleepAvailability.available ? "available" : "unavailable") + " - " + sleepAvailability.reason;
	}
	roonSvcStatus.set_status(text, mqttStatus.error);
}

// ---------------------------------------------------------------------------
// Experimental: Roon's own sleep timer, through Roon's private protocol.
// See roon-sleeptimer.js. Nothing here may disturb the official API or MQTT.
// ---------------------------------------------------------------------------
var sleepAvailability = { available: false, reason: "disabled in the extension settings" };
var sleepStates = {};      // zone_id -> { enabled, minutes, expires }
var sleepMqttCache = {};   // topic -> payload last published

var sleepTimer = roonSleepTimer.createSleepTimer({
	log: function (line) { console.log(line); },
	onZoneState: function (zoneId, state) {
		sleepStates[zoneId] = state;
		sleepTimerPublishZone(zoneId);
	},
	onAvailability: function (available, reason) {
		sleepAvailability = { available: available, reason: reason };
		sleepTimerPublishAvailability();
		updateStatus();
	}
});

function sleepTimerPublish(topic, payload, retain) {
	if (!mqttClient || !mqttClient.connected) { return; }
	if (sleepMqttCache[topic] === payload) { return; }
	sleepMqttCache[topic] = payload;
	mqttClient.publish(topic, payload, { retain: !!retain });
}

function sleepTimerPublishAvailability() {
	try {
		sleepTimerPublish(mySettings.mqttroot + '/sleep_timer/available', sleepAvailability.available ? 'true' : 'false', true);
		sleepTimerPublish(mySettings.mqttroot + '/sleep_timer/status', sleepAvailability.reason, true);
	} catch (err) {
		console.log('*** sleep timer: publishing availability failed: %s', err);
	}
}

function sleepTimerPublishZone(zoneId) {
	try {
		let state = sleepStates[zoneId];
		let zoneName = roonZoneFindById(zoneId);
		if (!state || !zoneName) { return; }
		let base = mySettings.mqttroot + '/' + zoneToMqttTopic(zoneName) + '/sleep_timer/';
		if (debug) { console.log('*** sleep timer: zone %s state %s', zoneName, JSON.stringify(state)); }
		sleepTimerPublish(base + 'enabled', state.enabled ? 'true' : 'false', mySettings.retain);
		sleepTimerPublish(base + 'minutes', state.minutes === null ? '' : String(state.minutes), mySettings.retain);
		sleepTimerPublish(base + 'expires', state.expires || '', mySettings.retain);
	} catch (err) {
		console.log('*** sleep timer: publishing zone state failed: %s', err);
	}
}

/** After the MQTT client (re)connected: publish everything again. */
function sleepTimerRepublishAll() {
	sleepMqttCache = {};
	sleepTimerPublishAvailability();
	for (var zoneId in sleepStates) {
		sleepTimerPublishZone(zoneId);
	}
}

/** Start or stop the private connection to match the settings and the paired Core. */
function sleepTimerApply() {
	try {
		if (!mySettings.sleeptimer) {
			sleepTimer.stop("disabled in the extension settings");
			sleepStates = {};
		} else if (!roonCore) {
			sleepTimer.stop("waiting for a paired Roon Core");
		} else {
			let host = (mySettings.sleeptimer_host || '').trim();
			if (!host && roonCore.moo && roonCore.moo.transport) { host = roonCore.moo.transport.host; }
			sleepTimer.start({
				host: host,
				coreId: roonCore.core_id,
				override: (mySettings.sleeptimer_brokerid || '').trim()
			});
		}
	} catch (err) {
		console.log('*** sleep timer: applying settings failed: %s', err);
	}
	updateStatus();
}

function setZoneSleepTimer(roonZone, message) {
	let zoneName = roonZone["display_name"];
	if (!mySettings.sleeptimer) {
		console.log('*** sleep timer: ignored command for zone %s, the sleep timer is disabled in the extension settings', zoneName);
		return;
	}
	let minutes = roonSleepTimer.parseMinutes(message);
	if (minutes === null) {
		console.log('*** sleep timer: invalid message for zone %s: "%s" (use off, 0 or whole minutes 1-%d)', zoneName, message, roonSleepTimer.MAX_MINUTES);
		return;
	}
	if (debug) { console.log('*** sleep timer: set zone %s to %d minute(s)', zoneName, minutes); }
	sleepTimer.set(roonZone["zone_id"], minutes).then(function (result) {
		if (!result.ok) {
			console.log('*** sleep timer: setting zone %s to %d minute(s) failed: %s', zoneName, minutes, result.why);
		} else if (result.skipped) {
			if (debug) { console.log('*** sleep timer: request for zone %s replaced by a newer one', zoneName); }
		} else if (!result.seen) {
			console.log('*** sleep timer: zone %s set to %d minute(s): %s', zoneName, minutes, result.why);
		} else if (debug) {
			console.log('*** sleep timer: zone %s now %s', zoneName, JSON.stringify(result.state));
		}
	});
}

function controlZone(zoneId, message) {
	if (debug) { console.log('*** sending command %s to zone with id=%s', message, zoneId); }
	roonCore.services.RoonApiTransport.control(zoneId, message.toString());
}

function controlOutput(outputId, message, zoneName) {
	if (debug) { console.log('*** sending command %s to output with id=%s in zone=%s', message, outputId, zoneName); }
	roonCore.services.RoonApiTransport.control(outputId, message.toString());
}

function adjustOutputVolume(outputId, message) {
	if (message.toString().toLowerCase() == 'mute') {
		roonCore.services.RoonApiTransport.mute(outputId, "mute");
	} else if (message.toString().toLowerCase() == 'unmute') {
		roonCore.services.RoonApiTransport.mute(outputId, "unmute");
	} else if (!isNaN(message)) {
		roonCore.services.RoonApiTransport.change_volume(outputId, "absolute", parseFloat(message.toString()), function () {
			roonCore.services.RoonApiTransport.mute(outputId, "unmute");
		});
	} else if (debug) {
		console.log('*** invalid message for volume/set topic message=%s', message)
	}
}

function addOutputToZone(roonZone, outputId, message) {
	let zoneName = roonZone["display_name"];
	let currentOutputs = [];
	for (var index in roonZone["outputs"]) {
		currentOutputs.push(roonZone["outputs"][index]["output_id"]);
	}
	if (trace) { console.log('*** currentOutputs=%s output["output_id"]=%s', currentOutputs, outputId); }
	if (!currentOutputs.includes(outputId)) {
		if (roonZone.outputs[Object.keys(roonZone.outputs)[0]].can_group_with_output_ids.includes(outputId)) {
			currentOutputs.push(outputId);
			roonCore.services.RoonApiTransport.group_outputs(currentOutputs);
		} else if (debug) {
			console.log('*** output %s cannot begrouped in zone %s', message, zoneName);
		}
	} else if (debug) {
		console.log('*** output %s already grouped in zone %s', message, zoneName);
	}
}

function removeOutputFromZone(roonZone, outputId, message) {
	let zoneName = roonZone["display_name"];
	let currentOutputs = [];
	for (var index in roonZone["outputs"]) {
		currentOutputs.push(roonZone["outputs"][index]["output_id"]);
	}
	if (currentOutputs.includes(outputId)) {
		roonCore.services.RoonApiTransport.ungroup_outputs([outputId]);
	} else if (debug) {
		console.log('*** output %s not found in zone %s', message, zoneName);
	}
}

function changeZoneSettings(roonZone, setting, message) {
	let zoneId = roonZone["zone_id"];
	if (setting === "shuffle") {
		let roonSettings = {
			shuffle: message.toString().toLowerCase()
		};
		roonCore.services.RoonApiTransport.change_settings(zoneId, roonSettings);
	} else if (setting === "repeat") {
		var loop_mode = "disabled";
		if (message.toString().toLowerCase() === "one") {
			loop_mode = "loop_one";
		} else if (message.toString().toLowerCase() === "all") {
			loop_mode = "loop";
		}
		let roonSettings = {
			loop: loop_mode
		};
		roonCore.services.RoonApiTransport.change_settings(zoneId, roonSettings);
	}
}

function changeOutputPower(outputId, message) {
	if (message.toString().toLowerCase() == "on") {
		roonCore.services.RoonApiTransport.convenience_switch(outputId, {});
		if (debug) { console.log("*** Wake-up %s from standby", outputId); }
	} else if (message.toString().toLowerCase() == "standby") {
		roonCore.services.RoonApiTransport.standby(outputId, {});
		if (debug) { console.log("*** Send %s to standby", outputId); }
	} else if (debug) {
		console.log("*** invalid message for power topic message=%s", message);
	}
}

function toMqttTopic(input) {
	return input.replace(/[#\+]/g, '-');
}

function zoneToMqttTopic(input) {
	return toMqttTopic(input.replace(/ \+ [0-9]?/, ''));
}

function roonZoneFindByMqttTopic(zonetopic) {
	for (var zonename in roonZones) {
		if (toMqttTopic(zonename.replace(/ \+ [0-9]?/, '')) == toMqttTopic(zonetopic)) {
			return roonZones[zonename];
		}
	}
	return null;
}

function roonZoneFindById(zoneid) {
	for (var zonename in roonZones) {
		if (roonZones[zonename]["zone_id"] === zoneid) {
			return zonename;
		}
	}
	return null;
}

function roonZoneFindOutputByName(zonename, outputname) {
	for (var output in roonZones[zonename]["outputs"]) {
		if (toMqttTopic(roonZones[zonename]["outputs"][output]["display_name"].toLowerCase()) === toMqttTopic(outputname.toString().toLowerCase())) {
			return roonZones[zonename]["outputs"][output];
		}
	}
	return null;
}

function roonOutputFindByName(outputname) {
	for (var zonename in roonZones) {
		for (var output in roonZones[zonename]["outputs"]) {
			if (roonZones[zonename]["outputs"][output]["display_name"].toLowerCase() === outputname.toString().toLowerCase()) {
				return roonZones[zonename]["outputs"][output];
			}
		}
	}
	return null;
}


function roonZoneJsonChangeOutputs(zoneData) {
	var newOutputs = {};
	for (var index in zoneData["outputs"]) {
		newOutputs[zoneData["outputs"][index]["display_name"]] = JSON.parse(JSON.stringify(zoneData["outputs"][index]));
	}
	zoneData["outputs"] = JSON.parse(JSON.stringify(newOutputs));
	return zoneData;
}

function makeLayout(settings) {
	var l = {
		values: settings,
		layout: [],
		has_error: false
	};
	l.layout.push({
		type: "label",
		title: "MQTT Broker settings",
	});
	l.layout.push({
		type: "dropdown",
		title: "Protocol",
		values: [
			{ title: "mqtt", value: 'mqtt://' },
			{ title: "mqtts", value: 'mqtts://' }
		],
		setting: "mqttprotocol",
	});
	l.layout.push({
		type: "string",
		title: "Broker Host/IP",
		setting: "mqttbroker",
	});
	l.layout.push({
		type: "integer",
		title: "Broker TCP Port",
		setting: "mqttport",
	});
	l.layout.push({
		type: "string",
		title: "MQTT Root Topic",
		setting: "mqttroot",
	});
	l.layout.push({
		type: "label",
		title: "Authentication (optional)",
	});
	l.layout.push({
		type: "string",
		title: "Username",
		setting: "mqttusername",
	});
	l.layout.push({
		type: "string",
		title: "Password",
		setting: "mqttpassword",
	});
	l.layout.push({
		type: "label",
		title: "TLS options (optional)",
	});
	l.layout.push({
		type: "dropdown",
		title: "Validate Certificate Chain ",
		setting: "tls_rejectUnauthorized",
		values: [
			{ title: "No (allow self-signed)", value: false },
			{ title: "Yes (more secure)", value: true }
		],
	});
	l.layout.push({
		type: "string",
		title: "CA Certificate File",
		description: "test",
		setting: "tls_cafile",
	});
	l.layout.push({
		type: "label",
		title: "Logging",
	});
	l.layout.push({
		type: "dropdown",
		title: "Debug output",
		values: [
			{ title: "Disable", value: false },
			{ title: "Enable", value: true }
		],
		setting: "debug"
	});
	l.layout.push({
		type: "dropdown",
		title: "Retain messages",
		values: [
			{ title: "Disable", value: false },
			{ title: "Enable", value: true }
		],
		setting: "retain"
	});
	l.layout.push({
		type: "label",
		title: "Experimental: Roon sleep timer (private protocol)",
	});
	l.layout.push({
		type: "dropdown",
		title: "Sleep timer via Roon's private protocol (experimental, may break after a Roon update)",
		values: [
			{ title: "Disable", value: false },
			{ title: "Enable", value: true }
		],
		setting: "sleeptimer"
	});
	let brokerIdItem = {
		type: "string",
		title: "Server broker id override (optional, 32 hex characters)",
		setting: "sleeptimer_brokerid",
	};
	if (settings.sleeptimer_brokerid && !/^[0-9a-fA-F]{32}$/.test(String(settings.sleeptimer_brokerid).trim())) {
		brokerIdItem.error = "Leave empty, or enter exactly 32 hexadecimal characters";
		l.has_error = true;
	}
	l.layout.push(brokerIdItem);
	l.layout.push({
		type: "string",
		title: "Core host/IP override (optional)",
		setting: "sleeptimer_host",
	});
	return l;
}

function browseItem(zoneId, hierarchy, action) {
	if (action && hierarchy) {
		opts = { hierarchy: hierarchy, pop_all: true, action: action };
		roonCore.services.RoonApiBrowse.browse(opts, (err, r) => loadItemCallback(err, r, opts, function (itemKey) {
			if (itemKey) {
				opts = {
					hierarchy: hierarchy,
					item_key: itemKey,
					zone_or_output_id: zoneId,
				};
				roonCore.services.RoonApiBrowse.browse(opts, (err, r) => {
					if (debug) {
						console.log('*** RoonApiBrowse.browse control result: err=%s', JSON.stringify(err));
						console.log('*** RoonApiBrowse.browse control result: r=%s', JSON.stringify(r));
					}
				});
			} else if (debug) { console.log('*** Requested title: "%s" not found in hierarchy "%s".', action.title, hierarchy); }
		}));
	} else if (debug) { console.log('*** Incomplete browse request. hierarchy=%s, action=%s', hierarchy, JSON.stringify(action)); }
}

function loadItemCallback(err, r, opts, cb, offset) {
	var querySize = 100;
	if (!offset) offset = 0;

	if (debug) {
		console.log('*** RoonApiBrowse.browse result: err=%s', JSON.stringify(err));
		console.log('*** RoonApiBrowse.browse result: r=%s', JSON.stringify(r));
	}
	opts.count = querySize;
	opts.offset = offset;

	roonCore.services.RoonApiBrowse.load(opts, (err, r) => {
		if (debug) {
			console.log('*** RoonApiBrowse.load result: err=%s', JSON.stringify(err));
			console.log('*** RoonApiBrowse.load result: r=%s', JSON.stringify(r));
		}
		if (!err) {
			var foundItem;
			var actionListItem;
			for (var i in r.items) {
				var item = r.items[i]
				if (debug) { console.log('*** Checking item for requested action=%s item=%s', JSON.stringify(opts.action), JSON.stringify(item)); }
				if (!opts.action.title && item.hint === 'action') {
					// If no action.title is available, play first actionable item
					foundItem = item;
					break;
				}
				else if (item.title.toLowerCase() === opts.action.title) {
					foundItem = item;
					break;
				} else {
					if (!actionListItem && item.hint === 'action_list') {
						actionListItem = item;
					}
				}
			}
			if (!foundItem && r.items.length == querySize) {
				loadItemCallback(err, r, opts, cb, offset + querySize);
			} else if (foundItem && foundItem.hint === 'list') {
				opts = {
					hierarchy: opts.hierarchy,
					item_key: foundItem.item_key,
					action: {
						title: opts.action.album,
						action: opts.action.action
					}
				};
				roonCore.services.RoonApiBrowse.browse(opts, (err, r) => loadItemCallback(err, r, opts, cb));
			} else if (!foundItem && actionListItem) {
				opts = {
					hierarchy: opts.hierarchy,
					item_key: actionListItem.item_key,
					action: {
						title: opts.action.action
					}
				};
				roonCore.services.RoonApiBrowse.browse(opts, (err, r) => loadItemCallback(err, r, opts, cb));
			} else {
				var itemKey;
				if (foundItem) { itemKey = foundItem.item_key; }
				cb && cb(itemKey);
			}
		}
	});
}

var roon = new RoonApi({
	extension_id: 'nl.fjgalesloot.mqtt',
	display_name: "MQTT Extension",
	display_version: package_json.version,
	publisher: 'Floris Jan Galesloot',
	email: 'fjgalesloot@triplew.nl',
	website: 'https://github.com/fjgalesloot/roon-extension-mqtt',

	core_paired: function (core_) {
		roonCore = core_;
		let transport = core_.services.RoonApiTransport;
		transport.subscribe_zones(function (cmd, data) {
			if (debug) { console.log('*** we know of zones: %s', Object.keys(roonZones)); }
			if (typeof data !== "undefined") {
				for (var zoneEvent in data) {
					if (debug) { console.log('*** zoneevent=%s', zoneEvent); }
					if (zoneEvent == 'zones_removed') {
						for (var zoneIndex in data[zoneEvent]) {
							var zoneId = data[zoneEvent][zoneIndex];
							zoneName = roonZoneFindById(zoneId);
							if (debug) { console.log('*** removed zone with id %s and name %s', zoneId, zoneName); }
							mqttPublishJson(mySettings.mqttroot + '/' + zoneToMqttTopic(zoneName), mqttClient, { 'state': 'removed' }, mySettings.retain);
							delete roonZones[zoneName];
						}
					} else {
						var zones = data[zoneEvent];
						var newZones = (zoneEvent == 'zones' || zoneEvent == 'zones_added');
						for (var index in zones) {
							var zoneData = roonZoneJsonChangeOutputs(zones[index]);
							var zoneName = zoneData.display_name || roonZoneFindById(zoneData.zone_id);
							//var regex = '';
							if (zoneName) {
								if (zoneEvent != 'zones_seek_changed') {
									// zones_seek_changed only passes seek/queue position. Do not refresh zone cache
									roonZones[zoneName] = JSON.parse(JSON.stringify(zoneData));
								} else {
									roonZones[zoneName].queue_time_remaining = zoneData.queue_time_remaining;
									roonZones[zoneName].seek_position = zoneData.seek_position;
								}
								if (trace) { console.log('*** publising(if needed) to zone %s: %s', zoneName, JSON.stringify(zoneData)); }
								mqttPublishJson(mySettings.mqttroot + '/' + zoneToMqttTopic(zoneName), mqttClient, zoneData, mySettings.retain);
								if (newZones) { sleepTimerPublishZone(zoneData.zone_id); }
							}
						}
					}
				}
			}
		});
		sleepTimerApply();
	},

	core_unpaired: function (core_) {
		console.log(core_.core_id,
			core_.display_name,
			core_.display_version,
			"-",
			"LOST");
		if (roonCore && roonCore.core_id === core_.core_id) {
			sleepTimer.stop("the Roon Core was unpaired");
		}
	}
});

var saveDefaultSetting = false;
var mySettings = roon.load_config("settings");
if (!mySettings) {
	mySettings = {
		mqttbroker: "localhost",
		mqttprotocol: "mqtt://",
		mqttport: 1883,
		mqttroot: 'roon',
		debug: false,
		tls_rejectUnauthorized: false
	}
	saveDefaultSetting = true;
};

if (typeof mySettings.debug !== 'undefined') {
	debug = mySettings.debug;
} else {
	// Set debug to false when setting is
	mySettings.debug = false;
	saveDefaultSetting = true;
}
if (typeof mySettings.mqttport === 'undefined') {
	mySettings.mqttport = 1883;
	saveDefaultSetting = true;
}
if (typeof mySettings.mqttroot === 'undefined') {
	mySettings.mqttroot = 'roon';
	saveDefaultSetting = true;
} else if (mySettings.mqttroot != toMqttTopic(mySettings.mqttroot)) {
	mySettings.mqttroot = toMqttTopic(mySettings.mqttroot);
	saveDefaultSetting = true;
}
if (typeof mySettings.tls_rejectUnauthorized === 'undefined') {
	mySettings.tls_rejectUnauthorized = false;
	saveDefaultSetting = true;
}
if (typeof mySettings.sleeptimer === 'undefined') {
	mySettings.sleeptimer = false;
	saveDefaultSetting = true;
}

if (saveDefaultSetting) { roon.save_config("settings", mySettings); }
if (debug) { console.log('*** starting with Settings=%s', JSON.stringify(mySettings)); }
var roonSvcStatus = new RoonApiStatus(roon);

var roonSvcSettings = new RoonApiSettings(roon, {
	get_settings: function (cb) {
		cb(makeLayout(mySettings));
	},
	save_settings: function (req, isDryRun, settings) {
		let l = makeLayout(settings.values);
		req.send_complete(l.has_error ? "NotValid" : "Success", { settings: l });

		if (!isDryRun && !l.has_error) {
			mySettings = l.values;
			roonSvcSettings.update_settings(l);
			roon.save_config("settings", mySettings);
		}
		if (typeof mySettings.debug !== 'undefined') {
			debug = mySettings.debug;
		}
		if (debug) { console.log('*** new setting, reconnecting mqtt client. Settings=%s', JSON.stringify(mySettings)); }
		mqttGetClient();
		if (!isDryRun && !l.has_error) { sleepTimerApply(); }
	}
});

roon.init_services({
	required_services: [RoonApiTransport, RoonApiBrowse],
	provided_services: [roonSvcSettings, roonSvcStatus]
});

mqttGetClient();
roon.start_discovery();