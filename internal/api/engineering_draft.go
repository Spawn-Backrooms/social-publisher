package api

import (
 "net/http"
 "strings"
 "socialpublisher/internal/engineeringmilestone"
 "socialpublisher/internal/store"
)

const engineeringDraftPath="/v1/lifecycle/engineering-drafts"

func (s *Server) saveEngineeringDraft(w http.ResponseWriter,r *http.Request){
 g:=s.Lifecycle
 if g==nil || !g.EngineeringDraftsEnabled {writeError(w,503,"engineering_drafts_disabled","Held draft intake is paused.");return}
 username,_:=r.Context().Value(lifecycleUsernameKey{}).(string)
 if !strings.EqualFold(username,"SpawnBackrooms"){writeError(w,409,"lifecycle_account_changed","The configured X destination has changed.");return}
 var input engineeringmilestone.DraftInput
 if err:=decodeJSON(w,r,&input);err!=nil {writeError(w,400,"invalid_engineering_draft","Use the privacy-filtered outcome envelope.");return}
 draft,err:=engineeringmilestone.NewHeldDraft(input,g.AccountID,g.ProviderUserID,s.now().UnixMilli())
 if err!=nil {writeError(w,400,"invalid_engineering_draft","Use the privacy-filtered outcome envelope.");return}
 db,ok:=s.Store.(store.EngineeringDraftStore)
 if !ok {writeError(w,503,"engineering_drafts_unavailable","Native held draft storage is unavailable.");return}
 saved,err:=db.SaveEngineeringDraft(r.Context(),g.Owner,draft)
 if err!=nil{s.fail(w,err);return}
 expected,e:=engineeringmilestone.NewHeldDraft(input,g.AccountID,g.ProviderUserID,saved.CreatedAtMS)
 if e!=nil||saved!=expected {writeError(w,409,"engineering_draft_changed","The retained draft differs.");return}
 writeJSON(w,200,saved)
}
func (s *Server) getEngineeringDraft(w http.ResponseWriter,r *http.Request){
 g:=s.Lifecycle
 id:=r.PathValue("milestone_id")
 if !lifecycleDigest.MatchString(id){writeError(w,400,"invalid_engineering_draft","Use the original milestone ID.");return}
 username,_:=r.Context().Value(lifecycleUsernameKey{}).(string)
 if g==nil || !strings.EqualFold(username,"SpawnBackrooms"){writeError(w,409,"lifecycle_account_changed","The configured X destination has changed.");return}
 db,ok:=s.Store.(store.EngineeringDraftStore)
 if !ok {writeError(w,503,"engineering_drafts_unavailable","Native held draft storage is unavailable.");return}
 saved,err:=db.GetEngineeringDraft(r.Context(),g.Owner,id)
 if err!=nil{s.fail(w,err);return}
 expected,e:=engineeringmilestone.NewHeldDraft(saved.Input,g.AccountID,g.ProviderUserID,saved.CreatedAtMS)
 if e!=nil||saved!=expected||saved.Input.MilestoneID!=id{writeError(w,409,"engineering_draft_changed","The retained draft differs.");return}
 writeJSON(w,200,saved)
}
