import { ArrowRight, FolderOpen, Plus, Sparkles } from "lucide-react";
import { PROJECT_NAME_MAX_LENGTH } from "@eac/model";
import { useEffect, useState } from "react";
import { useWorkspaceStore } from "../store";

const formatDate = (value: string) => {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Recently edited";
  return new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit"
  }).format(date);
};

export function ProjectHome() {
  const projects = useWorkspaceStore((state) => state.projects);
  const createProject = useWorkspaceStore((state) => state.createProject);
  const openProject = useWorkspaceStore((state) => state.openProject);
  const error = useWorkspaceStore((state) => state.error);
  const [name, setName] = useState("Untitled canvas");

  useEffect(() => {
    document.querySelector<HTMLInputElement>("#new-project-name")?.focus();
  }, []);

  return (
    <main className="project-home">
      <section className="home-intro" aria-labelledby="home-title">
        <div className="product-mark" aria-hidden="true">
          <Sparkles size={18} strokeWidth={1.8} />
        </div>
        <p className="eyebrow">LOCAL VISUAL WORKBENCH</p>
        <h1 id="home-title">Agent Canvas</h1>
        <p className="home-lede">
          Draw, gather source material, and turn selected ideas into motion—without leaving the
          canvas.
        </p>
        <form
          className="new-project-form"
          onSubmit={(event) => {
            event.preventDefault();
            const trimmed = name.trim();
            if (trimmed) void createProject(trimmed);
          }}
        >
          <label htmlFor="new-project-name">Project name</label>
          <div className="field-action-row">
            <input
              id="new-project-name"
              value={name}
              onChange={(event) => setName(event.target.value)}
              maxLength={PROJECT_NAME_MAX_LENGTH}
            />
            <button className="primary-button" type="submit" disabled={!name.trim()}>
              <Plus size={16} />
              Create project
            </button>
          </div>
        </form>
        {error ? <p className="inline-error">{error}</p> : null}
      </section>

      <section className="recent-projects" aria-labelledby="recent-title">
        <div className="section-heading">
          <div>
            <p className="eyebrow">MANAGED LIBRARY</p>
            <h2 id="recent-title">Recent projects</h2>
          </div>
          <span>{projects.length} local</span>
        </div>
        {projects.length === 0 ? (
          <div className="empty-projects">
            <FolderOpen size={24} strokeWidth={1.5} />
            <p>Your projects will appear here after the first save.</p>
          </div>
        ) : (
          <div className="project-rows">
            {projects.map((project) => (
              <button
                className="project-row"
                key={project.id}
                onClick={() => void openProject(project.id)}
              >
                <span className="project-row-index" aria-hidden="true">
                  {project.name.slice(0, 2).toUpperCase()}
                </span>
                <span className="project-row-copy">
                  <strong>{project.name}</strong>
                  <small>Updated {formatDate(project.updatedAt)}</small>
                </span>
                <ArrowRight size={18} aria-hidden="true" />
              </button>
            ))}
          </div>
        )}
      </section>
    </main>
  );
}
