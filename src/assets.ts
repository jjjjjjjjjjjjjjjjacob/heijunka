// Starter roles, embedded in the compiled binary as text. `heijunka init` copies them to
// ~/.config/heijunka/roles/. Source files: assets/roles/.

import orchestratorYaml from "../assets/roles/orchestrator.yaml" with { type: "text" };
import orchestratorMd from "../assets/roles/orchestrator.md" with { type: "text" };
import architectYaml from "../assets/roles/architect.yaml" with { type: "text" };
import architectMd from "../assets/roles/architect.md" with { type: "text" };
import reviewerYaml from "../assets/roles/reviewer.yaml" with { type: "text" };
import reviewerMd from "../assets/roles/reviewer.md" with { type: "text" };
import backendYaml from "../assets/roles/backend.yaml" with { type: "text" };
import backendMd from "../assets/roles/backend.md" with { type: "text" };
import frontendYaml from "../assets/roles/frontend.yaml" with { type: "text" };
import frontendMd from "../assets/roles/frontend.md" with { type: "text" };
import mobileYaml from "../assets/roles/mobile.yaml" with { type: "text" };
import mobileMd from "../assets/roles/mobile.md" with { type: "text" };
import operatorYaml from "../assets/roles/operator.yaml" with { type: "text" };
import operatorMd from "../assets/roles/operator.md" with { type: "text" };
import researcherYaml from "../assets/roles/researcher.yaml" with { type: "text" };
import researcherMd from "../assets/roles/researcher.md" with { type: "text" };
import designerYaml from "../assets/roles/designer.yaml" with { type: "text" };
import designerMd from "../assets/roles/designer.md" with { type: "text" };
import workerYaml from "../assets/roles/worker.yaml" with { type: "text" };
import workerMd from "../assets/roles/worker.md" with { type: "text" };
import scoutYaml from "../assets/roles/scout.yaml" with { type: "text" };
import scoutMd from "../assets/roles/scout.md" with { type: "text" };

export const STARTER_ROLES: Record<string, { yaml: string; md: string }> = {
  orchestrator: { yaml: orchestratorYaml, md: orchestratorMd },
  architect: { yaml: architectYaml, md: architectMd },
  reviewer: { yaml: reviewerYaml, md: reviewerMd },
  backend: { yaml: backendYaml, md: backendMd },
  frontend: { yaml: frontendYaml, md: frontendMd },
  mobile: { yaml: mobileYaml, md: mobileMd },
  operator: { yaml: operatorYaml, md: operatorMd },
  researcher: { yaml: researcherYaml, md: researcherMd },
  designer: { yaml: designerYaml, md: designerMd },
  worker: { yaml: workerYaml, md: workerMd },
  scout: { yaml: scoutYaml, md: scoutMd },
};

export const STARTER_ROLE_NAMES = Object.keys(STARTER_ROLES);
