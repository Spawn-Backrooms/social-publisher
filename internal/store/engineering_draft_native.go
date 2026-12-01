package store

import (
 "context"
 "socialpublisher/internal/engineeringmilestone"
 "socialpublisher/internal/model"
)

// Only the Cloudflare native backend implements the held draft authority.
// It cannot create a post, target, or invoke a provider.
type EngineeringDraftStore interface {
 SaveEngineeringDraft(context.Context,model.Principal,engineeringmilestone.HeldDraft)(engineeringmilestone.HeldDraft,error)
 GetEngineeringDraft(context.Context,model.Principal,string)(engineeringmilestone.HeldDraft,error)
}
var _ EngineeringDraftStore=(*Native)(nil)
func(s *Native) SaveEngineeringDraft(ctx context.Context, owner model.Principal, draft engineeringmilestone.HeldDraft)(engineeringmilestone.HeldDraft,error){
 var result engineeringmilestone.HeldDraft
 err:=s.call(ctx,"SaveEngineeringDraft",&result,owner,draft)
 return result,err
}
func(s *Native) GetEngineeringDraft(ctx context.Context, owner model.Principal, id string)(engineeringmilestone.HeldDraft,error){
 var result engineeringmilestone.HeldDraft
 err:=s.call(ctx,"GetEngineeringDraft",&result,owner,id)
 return result,err
}
