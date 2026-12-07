"use strict";

/** Every AMS V2 model, in one place for the index migration and tests. V1 models are not listed. */
module.exports = {
    amsV2AccountMapping: require("../api-server/models/amsV2AccountMapping.model"),
    amsV2Subscription: require("../api-server/models/amsV2Subscription.model"),
    amsV2Activation: require("../api-server/models/amsV2Activation.model"),
    amsV2Notification: require("../api-server/models/amsV2Notification.model"),
    amsV2FileTask: require("../api-server/models/amsV2FileTask.model"),
    amsV2Fact: require("../api-server/models/amsV2Fact.model"),
    amsV2FactConflict: require("../api-server/models/amsV2FactConflict.model"),
    amsV2Generation: require("../api-server/models/amsV2Generation.model"),
    amsV2ReportRow: require("../api-server/models/amsV2ReportRow.model"),
    amsV2Publication: require("../api-server/models/amsV2Publication.model"),
    amsV2SourceOwnership: require("../api-server/models/amsV2SourceOwnership.model"),
    amsV2ManagementObservation: require("../api-server/models/amsV2ManagementObservation.model"),
    amsV2V1ShadowHourly: require("../api-server/models/amsV2V1ShadowHourly.model"),
};
