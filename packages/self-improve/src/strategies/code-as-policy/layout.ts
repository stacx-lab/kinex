import path from "node:path"

// What a code-as-policy run keeps beside what every run does (common/layout.ts):
//   <run>/
//     drive.log                       what the jobs the driver started printed
//     candidates/C<n>/{manifest.json, payload/{programs/policy.py,lib,skills,memos}}
//     rounds/r<nnn>.json
//     practices/p<nnn>/               a job folder: one worker improving a candidate's program in one episode
//     evaluations/e<nnn>/             a job folder: one candidate's program run by itself in one episode of one seed
export const candidatesDir = (root: string) => path.join(root, "candidates")
export const candidateDir = (root: string, candidate: string) => path.join(candidatesDir(root), candidate)
export const roundsDir = (root: string) => path.join(root, "rounds")
export const practicesDir = (root: string) => path.join(root, "practices")
export const evaluationsDir = (root: string) => path.join(root, "evaluations")
