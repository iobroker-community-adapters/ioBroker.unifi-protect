# Older changes
## 2.0.0 (2026-12-26)
* (copilot, arteck) BREAKING: Adapter requires node.js >= 22.19.0, js-controller >= 6.0.11 and admin >= 7.7.22 now
* (GermanBluefox) Old motion events are deleted again. Current Protect versions use UUIDs as event IDs, so the events and their images filled up the states database
* (GermanBluefox) Images of motion events are only stored if the thumbnail is selected in the motions settings
* (dg1lxs) Motion event objects are no longer created if "Get Motions" is disabled
* (GermanBluefox) Polling no longer stops after the controller answered with an error
* (boergl) Prevent adapter crash and restart loop if the Protect controller returns an error or no response
* (jkl2e) Renew UniFi OS session proactively to avoid periodic "authorization failure" errors
* (jkl2e) Keep the realtime events websocket alive with pings and reconnect immediately, so events are no longer lost during quiet periods
* (jkl2e) Fix smart detection events being dropped as duplicates (event ids are UUIDs now)
* (jkl2e) Fix wrong camera names in the log messages of realtime events

## 1.0.1 (2024-06-06)
* (Scrounger) A Problem accessing the 'manual snapshot' folder has been fixed.
* (mcm1957) Dependencies have been updated

## 1.0.0 (2024-03-28)
* (mcm1957) BREAKING: Adapter requires node.js 18 and js-controller >= 5 now
* (mcm1957) Adapter has been moved to iobroker-community-adapters organisation
* (mcm1957) Dependencies have been updated

## 0.0.13 (2023-01-23)
* dependencies updates
* first implementation of realtime updates api
* lastMotion, lastRing, lcdMessage and smartDetectZone in realTimeEvents
* (Scrounger) Button to take manual snapshot added
* (Scrounger) real time events datapoints for every cam added
* (Scrounger) take snapshot and thumbnail for real time events added (base64 images)
* (Scrounger) thumbnail image for list of motion events added (base64 images)
* (Scrounger) small thumbnail image for list of motion events and real time events added (base64 images)
* (Scrounger) camera name for list of motion events added

## 0.0.12 (2021-03-14)
* added smart detections
* fixed some lastMotion stuff
* added UnifiOs Support for CloudKey

## 0.0.11 (2020-02-27)
* changed Admin interface a little
* added description for port
* fixed UDM Pro writeable states

## 0.0.10 (2020-02-26)
* travis ci for integration tests fixed
* actually use last x motion setting

## 0.0.9 (2020-02-21)
* lastMotion of camera only updating if neccessary
* first UDM integrations, changing settings NOT working yet

## 0.0.8 (2020-02-17)
* made motion Events optional (Last Motion is always stored)
* made interval and "last x seconds of motions" adjustable
* properly delete old motions

## 0.0.7 (2020-02-09)
* continuosly refresh motion events
* changed data structur
* added lastMotion Datapoint to each camera

## 0.0.6 (2020-02-08)
* make some settings changeable (name, osdSettings.*, recordingSettings.mode, ledSettings.isEnabled)

## 0.0.5 (2020-02-07)
* new logo
* added motion event data points

## 0.0.4 (2020-02-05)
* release-script test and some Readme changes

## 0.0.3 (03.02.2020)
* (Peter Baumert) first working rls on npm

## 0.0.1
* (Peter Baumert) initial release
