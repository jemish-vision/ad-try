const mongoose = require('mongoose');

const processedSQSMessageSchema = new mongoose.Schema({
  idempotencyId: {
    type: String,
    required: true,
  },
  state: {
    type: String,
    enum: ['IN_PROGRESS', 'COMPLETED'],
    default: 'COMPLETED',
  },
  leaseOwner: {
    type: String,
    default: null,
  },
  leaseUntil: {
    type: Date,
    default: null,
  },
  campaignApplied: {
    type: Boolean,
    default: false,
  },
  hourlyApplied: {
    type: Boolean,
    default: false,
  },
  stagedApplied: {
    type: Boolean,
    default: false,
  },
  conversionApplied: {
    type: Boolean,
    default: false,
  },
  managementApplied: {
    type: Boolean,
    default: false,
  },
  completedAt: {
    type: Date,
    default: null,
  },
  createdAt: {
    type: Date,
    default: Date.now,
    // Longer than SQS's 14-day maximum retention, so a late redelivery is still recognised.
    expires: '15d'
  }
});

processedSQSMessageSchema.index({ idempotencyId: 1 }, { unique: true });

module.exports = mongoose.model('processedSQSMessage', processedSQSMessageSchema);
