import type {
  ComputeIdentityManifestShaHostInput,
  ComputeIdentityManifestShaHostOutput,
  ReadEvolveBlockSkillHostInput,
  ReadEvolveBlockSkillHostOutput,
  WriteEvolveBlockSkillHostInput,
  WriteEvolveBlockSkillHostOutput,
} from "@/src/contracts/distiller-schemas";
import type {
  ComputeGitBlobShasHostInput,
  ComputeGitBlobShasHostOutput,
  ReadWikiDirectoryHostInput,
  ReadWikiDirectoryHostOutput,
  WriteWikiPageHostInput,
  WriteWikiPageHostOutput,
} from "@/src/contracts/memory-schemas";
import {
  computeIdentityManifestShaOnHost,
  readEvolveBlockSkillOnHost,
  writeEvolveBlockSkillOnHost,
} from "../repositories/distiller-host-repo";
import {
  computeGitBlobShasOnHost,
  readWikiDirectoryOnHost,
  writeWikiPageOnHost,
} from "../repositories/wiki-host-repo";

export interface DistillerHostHandlers {
  readEvolveBlockSkill(input: ReadEvolveBlockSkillHostInput): Promise<ReadEvolveBlockSkillHostOutput>;
  writeEvolveBlockSkill(input: WriteEvolveBlockSkillHostInput): Promise<WriteEvolveBlockSkillHostOutput>;
  computeIdentityManifestSha(
    input: ComputeIdentityManifestShaHostInput,
  ): Promise<ComputeIdentityManifestShaHostOutput>;
}

export interface MemoryHostHandlers extends DistillerHostHandlers {
  readWikiDirectory(input: ReadWikiDirectoryHostInput): Promise<ReadWikiDirectoryHostOutput>;
  computeGitBlobShas(input: ComputeGitBlobShasHostInput): Promise<ComputeGitBlobShasHostOutput>;
  writeWikiPage(input: WriteWikiPageHostInput): Promise<WriteWikiPageHostOutput>;
}

export function createDistillerHostHandlers(): DistillerHostHandlers {
  return {
    async readEvolveBlockSkill(input) {
      return readEvolveBlockSkillOnHost(input);
    },
    async writeEvolveBlockSkill(input) {
      return writeEvolveBlockSkillOnHost(input);
    },
    async computeIdentityManifestSha(input) {
      return computeIdentityManifestShaOnHost(input);
    },
  };
}

export function createMemoryHostHandlers(): MemoryHostHandlers {
  return {
    async readWikiDirectory(input) {
      return readWikiDirectoryOnHost(input);
    },
    async computeGitBlobShas(input) {
      return computeGitBlobShasOnHost(input);
    },
    async writeWikiPage(input) {
      return writeWikiPageOnHost(input);
    },
    ...createDistillerHostHandlers(),
  };
}
