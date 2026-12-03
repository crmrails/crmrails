import { Card } from '../kit'
import { useUser } from '../App'

export function Home() {
  const user = useUser()
  return (
    <Card title={`Hello, ${user.name}`}>
      <p className="muted">Pick a section on the left.</p>
    </Card>
  )
}
