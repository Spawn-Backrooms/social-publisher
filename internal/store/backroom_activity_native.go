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
