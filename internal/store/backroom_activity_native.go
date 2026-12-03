package store

import (
	"context"

	"socialpublisher/internal/backroomactivity"
	"socialpublisher/internal/model"
)

// Only native storage has the retained activity envelope and rollback-safe
// queue guard. Legacy storage continues to expose its existing capabilities.
type BackroomActivityStore interface {
	SaveBackroomActivityDraft(context.Context, model.Principal, backroomactivity.HeldDraft) (backroomactivity.HeldDraft, error)
	GetBackroomActivityDraft(context.Context, model.Principal, string) (backroomactivity.HeldDraft, error)
	GetBackroomActivityPost(context.Context, model.Principal, string) (model.Post, error)
}

func (s *Native) SaveBackroomActivityDraft(ctx context.Context, owner model.Principal, draft backroomactivity.HeldDraft) (backroomactivity.HeldDraft, error) {
	var saved backroomactivity.HeldDraft
	err := s.call(ctx, "SaveBackroomActivityDraft", &saved, owner, draft)
	return saved, err
}

func (s *Native) GetBackroomActivityDraft(ctx context.Context, owner model.Principal, id string) (backroomactivity.HeldDraft, error) {
	var saved backroomactivity.HeldDraft
	err := s.call(ctx, "GetBackroomActivityDraft", &saved, owner, id)
	return saved, err
}

func (s *Native) GetBackroomActivityPost(ctx context.Context, owner model.Principal, id string) (model.Post, error) {
	return s.post(ctx, "GetBackroomActivityPost", owner, id)
}

// BackroomActivityEvidenceStore is optional on other backends. The native
// receiver resolves the local review and its verification policy.
type BackroomActivityEvidenceStore interface {
	AttachBackroomActivityEvidence(context.Context, model.Principal, string, string) (backroomactivity.HeldEvidence, error)
	GetBackroomActivityEvidence(context.Context, model.Principal, string) (backroomactivity.HeldEvidence, error)
}

func (s *Native) AttachBackroomActivityEvidence(ctx context.Context, owner model.Principal, id, review string) (backroomactivity.HeldEvidence, error) {
	var evidence backroomactivity.HeldEvidence
	err := s.call(ctx, "AttachBackroomActivityEvidence", &evidence, owner, id, review)
	return evidence, err
}

func (s *Native) GetBackroomActivityEvidence(ctx context.Context, owner model.Principal, id string) (backroomactivity.HeldEvidence, error) {
	var evidence backroomactivity.HeldEvidence
	err := s.call(ctx, "GetBackroomActivityEvidence", &evidence, owner, id)
	return evidence, err
}
