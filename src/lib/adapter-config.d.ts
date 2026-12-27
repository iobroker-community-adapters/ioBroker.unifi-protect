// This file extends the AdapterConfig type from "@iobroker/types"

// Augment the globally declared type ioBroker.AdapterConfig
declare global {
    namespace ioBroker {
        interface AdapterConfig {
            protectip: string;
            /** Old versions of the configuration dialog stored the port as a string */
            protectport: number | string;
            username: string;
            password: string;
            /** Polling interval in seconds */
            interval: number;
            /** Interval in seconds to check the realtime connection */
            wsCheck: number;
            /** Create the objects of the single motion events */
            getMotions: boolean;
            /** Number of motion events per camera */
            numMotions: number;
            /** Age of the oldest motion event in seconds */
            secMotions: number;
            motionTypes: Record<string, boolean>;
            /** The selected states */
            statesFilter: { cameras: string[]; motions: string[] };
            downloadLastMotionThumb: boolean;
            downloadLastMotionThumbWidth: number;
            takeSnapshotForLastMotion: boolean;
            takeSnapshotForLastMotionWidth: number;
            /** Delay in seconds */
            takeSnapshotForLastMotionDelay: number;
            takeSnapshotManualWidth: number;
        }
    }
}

// this is required so the above AdapterConfig is found by TypeScript / type checking
export {};
